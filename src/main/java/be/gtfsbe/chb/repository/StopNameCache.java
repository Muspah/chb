package be.gtfsbe.chb.repository;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Collectors;

/**
 * Namen per taal uit {@code chb.quay_names} / {@code chb.stop_names} (ndov V132/V137), in het geheugen.
 * Eén volledige lezing kost ~20 s (de views rekenen sinds ndov V194 per rij: per id ~1-2 ms, alles samen traag),
 * dus per request lezen kan niet. Kijkt elke 5 minuten of de onderliggende tabellen veranderd zijn en leest dan
 * alles opnieuw: dat is de garantie dat de cache klopt. Na een curator-schrijfactie ({@link #refreshSoon()})
 * herlaadt hij alleen wat {@code chb.stop_change_log} sinds de vorige lezing noemt, met hun StopPlace en parent:
 * tijdens curatie las hij anders ~70 keer per uur alles (één volle core, gemeten 2026-12-18). Quay- en
 * StopPlace-id's zijn disjunct, dus één lookup per id volstaat.
 * Zolang de cache leeg is (opstart, of de views ontbreken) valt alles terug op de kale naam.
 */
@Component
public class StopNameCache {

    /** {@code disagreeLangs} alleen voor StopPlaces (quay_names heeft geen botsing), anders leeg. */
    public record Names(Map<String, String> names, String defaultName, String defaultLang, String nameReason,
                        String region, List<String> disagreeLangs) {
    }

    private static final Logger log = LoggerFactory.getLogger(StopNameCache.class);

    // names jsonb als "taal=naam"-array: geen JSON-parser nodig; een taalcode bevat nooit '='.
    private static final String SQL = """
        SELECT %s AS id, ARRAY(SELECT key || '=' || value FROM jsonb_each_text(names) ORDER BY key) AS names,
               default_name, default_lang, name_reason, region, %s AS disagree_langs
        FROM %s
        """;

    // Goedkoop wijzigingssignaal (chb#27): de tabellen waar beide views van afhangen (pg_depend). Elk verschil,
    // ook een stats-reset of herstart, geeft een verversing.
    private static final String CHANGES_SQL = """
        SELECT sum(n_tup_ins + n_tup_upd + n_tup_del) FROM pg_stat_user_tables
        WHERE relid IN ('chb.stop'::regclass, 'chb.quay'::regclass, 'chb.stop_attribute'::regclass,
                        'chb.quay_attribute'::regclass, 'chb.raw_stop'::regclass)
        """;

    // Wat een wijziging sinds een log-id kan raken. Namen lopen alleen omhoog (quay -> StopPlace -> parent), dus
    // de genoemde ids, de StopPlace van een quay, en van al die StopPlaces de parent. Een verplaatsing, merge of
    // herkoppeling noemt de oude en nieuwe eigenaar in old_value/new_value: elk getal daar telt mee (een id dat
    // geen quay of StopPlace is, of er een die niet geraakt is, kost alleen een overbodige herlezing).
    private static final String TOUCHED_SQL = """
        WITH c AS (SELECT stop_id, change_type, old_value, new_value FROM chb.stop_change_log WHERE id > ? AND id <= ?),
        base AS (SELECT stop_id AS id FROM c
                 UNION
                 SELECT v::bigint FROM c CROSS JOIN LATERAL unnest(ARRAY[c.old_value, c.new_value]) v
                 WHERE c.change_type NOT LIKE 'attribute%' AND v ~ '^[0-9]{1,18}$'),
        st AS (SELECT s.id FROM chb.stop s JOIN base b ON b.id = s.id
               UNION
               SELECT q.stop_id FROM chb.quay q JOIN base b ON b.id = q.id)
        SELECT false AS is_stop, q.id FROM chb.quay q JOIN base b ON b.id = q.id
        UNION
        SELECT true, id FROM st
        UNION
        SELECT true, s.parent_id FROM chb.stop s JOIN st ON st.id = s.id WHERE s.parent_id IS NOT NULL
        """;

    // Meer logregels dan dit (een import, of lang geen curatie): gewoon alles herlezen.
    private static final long MAX_TOUCHED_LOG_ROWS = 5_000;

    private final JdbcTemplate jdbcTemplate;
    private final ScheduledExecutorService executor = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "stop-name-cache");
        t.setDaemon(true);
        return t;
    });
    private final AtomicBoolean pending = new AtomicBoolean();
    private volatile Map<Long, Names> stops = Map.of();
    private volatile Map<Long, Names> quays = Map.of();
    // Open zodra de eerste lezing klaar is, gelukt of niet.
    private final CountDownLatch firstLoad = new CountDownLatch(1);
    // Telt elke wijziging van de namen; StopMapCache bouwt de kaart opnieuw op als hij verspringt.
    private final AtomicLong version = new AtomicLong();
    // Signaal bij de laatste geslaagde verversing; alleen op de executor-thread gebruikt.
    private Long loadedChanges;
    // Hoogste chb.stop_change_log-id dat de cache verwerkt heeft; -1 = nog geen volledige lezing. Executor-thread.
    private long logMark = -1;

    public StopNameCache(JdbcTemplate viewerJdbcTemplate) {
        this.jdbcTemplate = viewerJdbcTemplate;
        executor.scheduleWithFixedDelay(this::refreshIfChanged, 0, 5, TimeUnit.MINUTES);
    }

    /**
     * Na een curator-wijziging (ná de commit): de geraakte ids herladen, samengevoegd als er al een verversing wacht.
     * Een logregel van een transactie die pas na deze lezing commit (een import met een lager id) mist hij; die
     * neemt de 5-minutentik mee, net als wijzigingen die geen logregel geven.
     */
    public void refreshSoon() {
        if (pending.compareAndSet(false, true)) {
            executor.execute(() -> {
                pending.set(false);
                refreshTouched();
            });
        }
    }

    /**
     * Curator zette {@code name_<taal>} op {@code id}: zet die naam meteen in de cache, zodat de wijziging niet
     * op de volledige verversing (5-10 s) hoeft te wachten. Per id herladen kan niet, {@code stop_names WHERE
     * stop_id = ?} kost evenveel als alles. Een curatornaam wint in beide views altijd voor zijn taal; de default
     * volgt alleen als het de taal van de default is. Reden, parent-general en verwijderen: {@link #refreshSoon()}.
     */
    public synchronized void putCuratedName(long id, String lang, String value) {
        if (stops.containsKey(id)) {
            stops = withName(stops, id, lang, value);
        } else if (quays.containsKey(id)) {
            quays = withName(quays, id, lang, value);
        }
        version.incrementAndGet();
    }

    /**
     * Wacht na het opstarten op de eerste lezing (~20 s): wie de namen langer vasthoudt dan één antwoord (de kaart)
     * zou anders de kale namen bewaren. Mislukt de lezing of duurt ze te lang, dan gelden die toch.
     */
    public void awaitFirstLoad() {
        try {
            if (!firstLoad.await(45, TimeUnit.SECONDS)) {
                log.warn("Namencache na 45 s nog niet geladen, de kaart toont voorlopig kale namen");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    public long version() {
        return version.get();
    }

    // ponytail: kopie van de hele map (~70K items, enkele ms) per curatornaam; volstaat bij menselijk tempo.
    private static Map<Long, Names> withName(Map<Long, Names> map, long id, String lang, String value) {
        Names n = map.get(id);
        Map<String, String> names = new TreeMap<>(n.names());
        names.put(lang, value);
        boolean isDefault = lang.equals(n.defaultLang());
        Map<Long, Names> copy = new HashMap<>(map);
        copy.put(id, new Names(names, isDefault ? value : n.defaultName(), n.defaultLang(), n.nameReason(), n.region(),
            n.disagreeLangs()));
        return copy;
    }

    private void refreshIfChanged() {
        Long changes = changes();
        if (changes == null || !changes.equals(loadedChanges)) {
            refresh(changes);
        }
    }

    /**
     * {@code changes} en de log-id vóór het laden gelezen: wat tijdens het laden wijzigt, pakt de volgende tik of
     * {@link #refreshTouched()} opnieuw op.
     */
    private void refresh(Long changes) {
        try {
            long start = System.nanoTime();
            long mark = maxLogId();
            Map<Long, Names> newQuays = load("quay_id", "chb.quay_names", "NULL::text[]", null);
            Map<Long, Names> newStops = load("stop_id", "chb.stop_names", "disagree_langs", null);
            synchronized (this) {
                quays = newQuays;
                stops = newStops;
            }
            version.incrementAndGet();
            loadedChanges = changes;
            logMark = mark;
            log.info("Namencache ververst: {} StopPlaces, {} quays in {} ms", stops.size(), quays.size(),
                (System.nanoTime() - start) / 1_000_000);
        } catch (RuntimeException e) {
            log.warn("Namencache niet ververst, de vorige (of de kale naam) blijft gelden: {}", e.getMessage());
        } finally {
            firstLoad.countDown();
        }
    }

    private void refreshTouched() {
        try {
            long upto = maxLogId();
            if (logMark < 0 || upto - logMark > MAX_TOUCHED_LOG_ROWS) {
                refresh(changes());
                return;
            }
            if (upto == logMark) {
                return;
            }
            long start = System.nanoTime();
            List<Long> stopIds = new ArrayList<>();
            List<Long> quayIds = new ArrayList<>();
            jdbcTemplate.query(TOUCHED_SQL, rs -> {
                (rs.getBoolean("is_stop") ? stopIds : quayIds).add(rs.getLong("id"));
            }, logMark, upto);
            Map<Long, Names> newQuays = load("quay_id", "chb.quay_names", "NULL::text[]", quayIds);
            Map<Long, Names> newStops = load("stop_id", "chb.stop_names", "disagree_langs", stopIds);
            synchronized (this) {
                quays = merged(quays, quayIds, newQuays);
                stops = merged(stops, stopIds, newStops);
            }
            version.incrementAndGet();
            logMark = upto;
            log.info("Namencache bijgewerkt: {} StopPlaces, {} quays in {} ms", stopIds.size(), quayIds.size(),
                (System.nanoTime() - start) / 1_000_000);
        } catch (RuntimeException e) {
            log.warn("Namencache niet bijgewerkt, de 5-minutentik leest alles opnieuw: {}", e.getMessage());
            loadedChanges = null; // forceert die volledige lezing
        }
    }

    /** {@code map} met de ids uit {@code ids} vervangen door {@code fresh}; een id dat de view niet meer geeft, valt weg. */
    static Map<Long, Names> merged(Map<Long, Names> map, List<Long> ids, Map<Long, Names> fresh) {
        Map<Long, Names> copy = new HashMap<>(map);
        ids.forEach(copy::remove);
        copy.putAll(fresh);
        return copy;
    }

    private long maxLogId() {
        Long max = jdbcTemplate.queryForObject("SELECT coalesce(max(id), 0) FROM chb.stop_change_log", Long.class);
        return max == null ? 0 : max;
    }

    private Long changes() {
        try {
            return jdbcTemplate.queryForObject(CHANGES_SQL, Long.class);
        } catch (RuntimeException e) {
            return null; // geen signaal: gewoon verversen
        }
    }

    /** {@code ids} null = de hele view; anders alleen die ids (per id uitgerekend, zie ndov V194). */
    private Map<Long, Names> load(String idColumn, String view, String disagreeColumn, List<Long> ids) {
        Map<Long, Names> result = new HashMap<>();
        if (ids != null && ids.isEmpty()) {
            return result;
        }
        String sql = SQL.formatted(idColumn, disagreeColumn, view)
            + (ids == null ? "" : "WHERE " + idColumn + " = ANY(?)");
        Object[] args = ids == null ? new Object[0] : new Object[] {ids.toArray(Long[]::new)};
        jdbcTemplate.query(sql, rs -> {
            Map<String, String> names = new LinkedHashMap<>();
            java.sql.Array disagree = rs.getArray("disagree_langs");
            for (String pair : (String[]) rs.getArray("names").getArray()) {
                int eq = pair.indexOf('=');
                names.put(pair.substring(0, eq), pair.substring(eq + 1));
            }
            result.put(rs.getLong("id"), new Names(names, rs.getString("default_name"), rs.getString("default_lang"),
                rs.getString("name_reason"), rs.getString("region"), disagree == null ? List.of() : List.of((String[]) disagree.getArray())));
        }, args);
        return result;
    }

    public Names get(long id) {
        Names n = stops.get(id);
        return n != null ? n : quays.get(id);
    }

    /** Id's van StopPlaces ({@code stops}) of quays in {@code region}, uit de laatste verversing. */
    public Map<Long, Names> stopsInRegion(String region) {
        return inRegion(stops, region);
    }

    public Map<Long, Names> quaysInRegion(String region) {
        return inRegion(quays, region);
    }

    private static Map<Long, Names> inRegion(Map<Long, Names> map, String region) {
        return map.entrySet().stream().filter(e -> region.equals(e.getValue().region()))
            .collect(Collectors.toMap(Map.Entry::getKey, Map.Entry::getValue));
    }

    /**
     * De default van het taalgebied (taalgrens), anders de naam in de UI-taal, anders de kale naam.
     * Vertalingen staan enkel in het infopaneel (StopDetail.names).
     */
    public String display(long id, String lang, String bareName) {
        Names n = get(id);
        if (n == null) {
            return bareName;
        }
        if (n.defaultName() != null) {
            return n.defaultName();
        }
        String inLang = n.names().get(lang);
        return inLang != null ? inLang : bareName;
    }

    /** StopPlaces met {@code query} in een van hun namen (elke taal of de default); hoofdletterongevoelig. */
    public List<Long> stopIdsMatching(String query) {
        String q = query.toLowerCase(Locale.ROOT);
        // ponytail: lineaire scan over ~70K StopPlaces (enkele ms); een index pas als zoeken traag wordt.
        return stops.entrySet().stream()
            .filter(e -> matches(e.getValue(), q))
            .map(Map.Entry::getKey)
            .limit(10_000)
            .collect(Collectors.toList());
    }

    private static boolean matches(Names n, String q) {
        if (n.defaultName() != null && n.defaultName().toLowerCase(Locale.ROOT).contains(q)) {
            return true;
        }
        return n.names().values().stream().anyMatch(v -> v.toLowerCase(Locale.ROOT).contains(q));
    }
}
