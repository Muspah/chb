package be.gtfsbe.chb.repository;

import be.gtfsbe.chb.dto.Locality;
import be.gtfsbe.chb.web.InvalidRequestException;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Plaats en plaatsnamen (ndov V220/V221, #227), alleen lezen; alles uit de view en geocoding.place_label, de viewer
 * leidt zelf niets af. Leest via de chb_viewer-pool (leesrechten op geocoding: ndov V222). Schrijven gaat via
 * {@link StopEditorRepository} (set_attribute / set_place_name), alleen chb_editor.
 */
@Repository
public class LocalityRepository {

    // && ST_Expand: bbox-voorfilter op de gist-index; de geography-cast alleen kan die niet gebruiken (1,8 s i.p.v. ~35 ms).
    private static final String OPTIONS_SQL = """
        WITH q AS (SELECT geom FROM chb.quay WHERE id = ?)
        SELECT t.code, geocoding.place_label(t.code) AS label
        FROM q JOIN geocoding.topographic_place t ON t.kind = 'sub_municipality'
          AND t.geom && ST_Expand(q.geom, 0.04) AND ST_DWithin(t.geom::geography, q.geom::geography, 2000)
        UNION ALL
        SELECT t.code, geocoding.place_label(t.code)   -- gehucht (ndov V276): een punt, dus ruimer
        FROM q JOIN geocoding.topographic_place t ON t.kind = 'hamlet' AND ST_DWithin(t.point::geography, q.geom::geography, 4000)
        UNION   -- en altijd de plaats die de vervoerder noemt, ook verder weg
        SELECT t.code, geocoding.place_label(t.code)
        FROM geocoding.quay_locality_effective e JOIN geocoding.topographic_place t ON t.code = e.published_code
        WHERE e.quay_id = ? AND t.kind IN ('sub_municipality', 'hamlet')
        ORDER BY 2
        """;
    // = ANY(ARRAY(...)): een join op de view duwt quay_id niet door de GROUP BY heen (400 ms i.p.v. 3 ms).
    private static final String QUAYS_SQL = """
        SELECT quay_id, published_code AS locality_code, geocoding.place_label(published_code) AS locality
        FROM geocoding.quay_locality_effective
        WHERE quay_id = ANY (ARRAY(SELECT id FROM chb.quay WHERE stop_id = ? AND merged_into_id IS NULL))
        ORDER BY locality, quay_id
        """;
    private static final String QUAY_PATH = "concat_ws(' > ', CASE WHEN NOT s.is_wrapper AND s.name <> q.name THEN s.name END, q.name)";

    public static final java.util.Set<String> ISSUE_KINDS = java.util.Set.of("no_match", "neighbour_match", "bracket", "problem", "split");

    private final JdbcTemplate jdbc;

    public LocalityRepository(JdbcTemplate viewerJdbcTemplate) {
        this.jdbc = viewerJdbcTemplate;
    }

    /** Zelfde volgorde als StopViewerRepository.findDetail: eerst StopPlace, anders quay. */
    public boolean isStopPlace(long id) {
        return Boolean.TRUE.equals(jdbc.queryForObject("SELECT EXISTS (SELECT 1 FROM chb.stop WHERE id = ?)", Boolean.class, id));
    }

    /** Een fout bij het lezen (rechten, ontbrekende view) komt als {@code readError} mee, niet als lege plaats. */
    public Locality.Info find(long id, boolean quay, boolean withOptions) {
        try {
            if (!quay) {
                return new Locality.Info(null, List.of(), jdbc.query(QUAYS_SQL, (rs, n) ->
                    new Locality.QuayPlace(rs.getLong("quay_id"), rs.getString("locality_code"), rs.getString("locality")), id), null);
            }
            List<Locality> row = jdbc.query("SELECT *, geocoding.place_label(published_code) AS published_label FROM geocoding.quay_locality_effective WHERE quay_id = ?",
                (rs, n) -> locality(rs), id);
            List<Locality.Option> options = withOptions
                ? jdbc.query(OPTIONS_SQL, (rs, n) -> new Locality.Option(rs.getString("code"), rs.getString("label")), id, id)
                : List.of();
            return new Locality.Info(row.isEmpty() ? null : row.get(0), options, List.of(), null);
        } catch (DataAccessException e) {
            return new Locality.Info(null, List.of(), List.of(), e.getMostSpecificCause().getMessage());
        }
    }

    private static Locality locality(ResultSet rs) throws SQLException {
        Map<String, String> bare = new LinkedHashMap<>();
        Map<String, String> bareSource = new LinkedHashMap<>();
        for (String l : List.of("nl", "fr", "de")) {
            if (rs.getString("bare_name_" + l) != null) {
                bare.put(l, rs.getString("bare_name_" + l));
                bareSource.put(l, rs.getString("bare_name_" + l + "_source"));
            }
        }
        return new Locality(rs.getString("locality_code"), rs.getString("locality_source"), rs.getString("locality"),
            rs.getString("locality_error"), rs.getString("reason"), bare, bareSource, rs.getString("published_code"),
            rs.getString("published_label"));
    }

    public Optional<Locality.Place> findPlace(String code) {
        List<Locality.Place> places = jdbc.query("""
            SELECT t.code, t.kind, geocoding.place_label(t.code) AS label, t.languages, t.statbel_name_nl, t.statbel_name_fr,
                   t.parent_code, geocoding.place_label(t.parent_code) AS parent_label,
                   -- een gehucht heeft alleen een punt: een cirkeltje, zodat de kaart het als elke plaats tekent
                   ST_AsGeoJSON(coalesce(ST_SimplifyPreserveTopology(t.geom, 0.0001), ST_Buffer(t.point::geography, 150)::geometry), 6) AS geojson
            FROM geocoding.topographic_place t WHERE t.code = ?
            """, (rs, n) -> new Locality.Place(rs.getString("code"), rs.getString("kind"), rs.getString("label"),
                Arrays.asList((String[]) rs.getArray("languages").getArray()), rs.getString("statbel_name_nl"),
                rs.getString("statbel_name_fr"), rs.getString("parent_code"), rs.getString("parent_label"),
                null, null, 0, rs.getString("geojson")), code);
        if (places.isEmpty()) {
            return Optional.empty();
        }
        Locality.Place p = places.get(0);
        List<Locality.PlaceName> names = jdbc.query("""
            SELECT lang, name, source, curated_by, curated_at, replaced_name, replaced_source
            FROM geocoding.topographic_place_name WHERE code = ? ORDER BY lang
            """, (rs, n) -> new Locality.PlaceName(rs.getString("lang"), rs.getString("name"), rs.getString("source"),
                rs.getString("curated_by"), rs.getObject("curated_at", OffsetDateTime.class), rs.getString("replaced_name"),
                rs.getString("replaced_source")), code);
        // De gepubliceerde plaats, zoals het paneel hem toont; één query voor voorbeeld en aantal (~140 ms).
        long[] count = {0};
        List<Locality.SampleQuay> sample = jdbc.query("""
            SELECT q.id, q.name, count(*) OVER () AS total
            FROM geocoding.quay_locality_effective e JOIN chb.quay q ON q.id = e.quay_id
            WHERE e.published_code = ? AND q.merged_into_id IS NULL ORDER BY q.name, q.id LIMIT 8
            """, (rs, n) -> {
                count[0] = rs.getLong("total");
                return new Locality.SampleQuay(rs.getLong("id"), rs.getString("name"));
            }, code);
        return Optional.of(new Locality.Place(p.code(), p.kind(), p.label(), p.languages(), p.statbelNameNl(), p.statbelNameFr(),
            p.parentCode(), p.parentLabel(), names, sample, count[0], p.geojson()));
    }

    public List<Locality.MissingName> findMissingNames() {
        return jdbc.query("""
            SELECT m.code, array_agg(m.lang ORDER BY m.lang) AS langs, min(m.statbel_name) AS statbel_name, min(m.parent_name) AS parent_name,
                   coalesce(min(c.n), 0) AS quays
            FROM geocoding.topographic_place_missing_name m
            -- één scan i.p.v. een subquery per plaats: (key, value) heeft geen index (15 s i.p.v. 75 ms)
            LEFT JOIN (SELECT value, count(*) AS n FROM chb.quay_attribute WHERE key = '_locality_code' GROUP BY value) c ON c.value = m.code
            GROUP BY m.code ORDER BY min(m.parent_name), min(m.statbel_name)
            """, (rs, n) -> new Locality.MissingName(rs.getString("code"), Arrays.asList((String[]) rs.getArray("langs").getArray()),
                rs.getString("statbel_name"), rs.getString("parent_name"), rs.getLong("quays")));
    }

    /**
     * Werklijsten uit de view. kind: no_match / neighbour_match (een taal met die reden), bracket (plaats zonder officiële
     * naam), problem (no_place, no_name, locality_error), split (StopPlace met quays in verschillende gepubliceerde plaatsen).
     * Twee lagen: binnen filteren en tellen zonder de kolom locality (place_label per quay: 3-4 s over alle rijen),
     * buiten place_label alleen voor de rijen van de pagina (~0,3 s). bracket filtert op de codes waarvan place_label
     * met '[' begint: dezelfde tekst als locality, één keer per plaats berekend.
     */
    public List<Locality.Issue> findIssues(String kind, String query, int limit, int offset) {
        String like = "%" + (query == null ? "" : query) + "%";
        if (kind.equals("split")) {
            return jdbc.query("""
                SELECT id, path, (SELECT string_agg(coalesce(geocoding.place_label(c), c), ' | ') FROM unnest(codes) c) AS locality,
                       NULL AS reason, total
                FROM (SELECT s.id, s.name AS path, array_agg(DISTINCT e.published_code ORDER BY e.published_code) AS codes,
                             count(*) OVER () AS total
                      FROM chb.stop s JOIN chb.quay q ON q.stop_id = s.id AND q.merged_into_id IS NULL AND q.disabled_at IS NULL
                      JOIN geocoding.quay_locality_effective e ON e.quay_id = q.id
                      WHERE s.merged_into_id IS NULL AND s.disabled_at IS NULL AND s.name ILIKE ?
                      GROUP BY s.id, s.name HAVING count(DISTINCT e.published_code) > 1
                      ORDER BY s.name, s.id LIMIT ? OFFSET ?) x
                ORDER BY path, id
                """, this::issue, like, limit, offset);
        }
        String filter = switch (kind) {
            case "no_match" -> "e.reason LIKE '%=no_match%'";
            case "neighbour_match" -> "e.reason LIKE '%=neighbour_match%'";
            case "bracket" -> "e.locality_code IN (SELECT code FROM geocoding.topographic_place WHERE geocoding.place_label(code) LIKE '[%')";
            case "problem" -> "(e.reason IN ('no_place', 'no_name') OR e.locality_error IS NOT NULL)";
            default -> throw new IllegalArgumentException(kind); // de controller laat alleen ISSUE_KINDS door
        };
        return jdbc.query("SELECT id, path, coalesce(geocoding.place_label(code), error, code) AS locality, reason, total FROM ("
            + "SELECT q.id, " + QUAY_PATH + " AS path, e.locality_code AS code, e.locality_error AS error, e.reason,"
            + " count(*) OVER () AS total"
            + " FROM geocoding.quay_locality_effective e JOIN chb.quay q ON q.id = e.quay_id JOIN chb.stop s ON s.id = q.stop_id"
            + " WHERE q.merged_into_id IS NULL AND q.disabled_at IS NULL AND " + filter + " AND " + QUAY_PATH + " ILIKE ?"
            + " ORDER BY 2, 1 LIMIT ? OFFSET ?) x ORDER BY path, id", this::issue, like, limit, offset);
    }

    /** Hele werklijst (~1.400 rijen, ~1,5 s: de view rekent alles), meeste quays eerst; filteren doet de browser. */
    public List<Locality.PrefixCandidate> findPrefixCandidates() {
        return jdbc.query("""
            SELECT w.operator, w.prefix, w.sub_code, w.sub_label, w.municipality_code,
                   geocoding.place_label(w.municipality_code) AS municipality_label, w.quays, w.examples, w.quay_ids
            FROM geocoding.locality_prefix_worklist w
            ORDER BY w.quays DESC, w.operator, w.prefix
            """, (rs, n) -> new Locality.PrefixCandidate(rs.getString("operator"), rs.getString("prefix"), rs.getString("sub_code"),
                rs.getString("sub_label"), rs.getString("municipality_code"), rs.getString("municipality_label"), rs.getLong("quays"),
                Arrays.asList((String[]) rs.getArray("examples").getArray()), Arrays.asList((Long[]) rs.getArray("quay_ids").getArray())));
    }

    /**
     * Plaatsen bij de quays van een voorvoegsel: deelgemeenten tot 2 km, gehuchten tot 4 km (zoals OPTIONS_SQL). Talen: die van
     * de gemeente rond het middelpunt van de quays, waar een nieuw gehucht standaard komt.
     */
    public Locality.PrefixPlaces findPrefixPlaces(List<Long> quayIds) {
        Long[] ids = quayIds.toArray(Long[]::new);
        List<Locality.Option> options = jdbc.query("""
            WITH q AS MATERIALIZED (SELECT geom FROM chb.quay WHERE id = ANY (?) AND geom IS NOT NULL)
            SELECT t.code, geocoding.place_label(t.code) AS label FROM geocoding.topographic_place t
            WHERE t.kind = 'sub_municipality' AND EXISTS (SELECT 1 FROM q WHERE t.geom && ST_Expand(q.geom, 0.04)
                                                          AND ST_DWithin(t.geom::geography, q.geom::geography, 2000))
               OR t.kind = 'hamlet' AND EXISTS (SELECT 1 FROM q WHERE ST_DWithin(t.point::geography, q.geom::geography, 4000))
            ORDER BY 2
            """, (rs, n) -> new Locality.Option(rs.getString("code"), rs.getString("label")), (Object) ids);
        return jdbc.query("""
            WITH c AS (SELECT ST_Centroid(ST_Collect(geom)) AS p FROM chb.quay WHERE id = ANY (?))
            SELECT ST_X(c.p) AS lon, ST_Y(c.p) AS lat, t.languages FROM c
            LEFT JOIN geocoding.topographic_place t ON t.kind = 'municipality' AND ST_Covers(t.geom, c.p)
            WHERE c.p IS NOT NULL LIMIT 1
            """, (rs, n) -> new Locality.PrefixPlaces(options, rs.getArray("languages") == null ? List.of()
                : Arrays.asList((String[]) rs.getArray("languages").getArray()), rs.getDouble("lon"), rs.getDouble("lat")), (Object) ids)
            .stream().findFirst().orElseThrow(() -> new InvalidRequestException("Geen quays met een locatie."));
    }

    public List<Locality.PrefixDecision> findPrefixDecisions() {
        return jdbc.query("""
            SELECT id, prefix, place_code, geocoding.place_label(place_code) AS place_label,
                   geocoding.place_label(locality_code) AS locality_label, decision, note, curated_by, curated_at
            FROM geocoding.locality_prefix ORDER BY curated_at DESC, id DESC
            """, (rs, n) -> new Locality.PrefixDecision(rs.getLong("id"), rs.getString("prefix"), rs.getString("place_code"),
                rs.getString("place_label"), rs.getString("locality_label"), rs.getString("decision"), rs.getString("note"), rs.getString("curated_by"),
                rs.getObject("curated_at", OffsetDateTime.class)));
    }

    private static final java.time.Duration OVERVIEW_TTL = java.time.Duration.ofHours(1);
    private final AtomicReference<Locality.NameOverview> nameOverview = new AtomicReference<>();

    /**
     * Per gemeente, plus alle StopPlaces die nog gecureerd moeten worden (ook zonder gemeente): niet klaar, of uncurated: een quay
     * zonder plaats of kale naam van een curator (een automatische splitsing telt niet). De functie (ndov V279) rekent ~6 s over heel
     * België: één keer per uur, gelijktijdige vragen wachten erop.
     */
    public synchronized Locality.NameOverview findNameOverview() {
        Locality.NameOverview cached = nameOverview.get();
        if (cached != null && cached.at().isAfter(OffsetDateTime.now().minus(OVERVIEW_TTL))) {
            return cached;
        }
        List<Locality.NameStatus> municipalities = new ArrayList<>();
        List<Long> todo = new ArrayList<>();
        jdbc.query("""
            SELECT municipality_code, geocoding.place_label(municipality_code) AS municipality, count(*) AS stops,
                   count(*) FILTER (WHERE done) AS done,
                   coalesce(array_agg(stop_id) FILTER (WHERE NOT done OR uncurated), '{}') AS todo
            FROM geocoding.stop_locality_name_worklist(NULL) WHERE served GROUP BY municipality_code ORDER BY municipality
            """, rs -> {
                if (rs.getString("municipality_code") != null) {
                    municipalities.add(new Locality.NameStatus(rs.getString("municipality_code"), rs.getString("municipality"),
                        rs.getLong("stops"), rs.getLong("done")));
                }
                todo.addAll(Arrays.asList((Long[]) rs.getArray("todo").getArray()));
            });
        Locality.NameOverview fresh = new Locality.NameOverview(OffsetDateTime.now(), municipalities, todo);
        nameOverview.set(fresh);
        return fresh;
    }

    // Zelfde keuze als de functie: een StopPlace hoort bij de gemeente van de meeste van haar levende quays.
    private static final String STOP_MUNICIPALITY_SQL = """
        SELECT mode() WITHIN GROUP (ORDER BY p.parent_code)
        FROM geocoding.quay_locality_effective e JOIN geocoding.topographic_place p ON p.code = e.locality_code
        WHERE e.quay_id = ANY (ARRAY(SELECT q.id FROM chb.quay q WHERE q.stop_id = ? AND q.merged_into_id IS NULL AND q.disabled_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM chb.stop_attribute d WHERE d.stop_id = q.id AND d.key = 'deleted_at')))
        """;

    /** Eén StopPlace (of die van een quay) opnieuw rekenen (~0,6 s, haar gemeente) en in het bewaarde overzicht bijwerken. */
    public Locality.NameTodo findNameTodo(long id) {
        long stopId = jdbc.queryForObject("SELECT coalesce((SELECT stop_id FROM chb.quay WHERE id = ?), ?)", Long.class, id, id);
        String municipality = jdbc.queryForObject(STOP_MUNICIPALITY_SQL, String.class, stopId);
        if (municipality == null) { // geen plaats: niet per gemeente te rekenen, dus wat het overzicht zegt
            return new Locality.NameTodo(stopId, findNameOverview().todo().contains(stopId));
        }
        boolean todo = Boolean.TRUE.equals(jdbc.queryForObject(
            "SELECT EXISTS (SELECT 1 FROM geocoding.stop_locality_name_worklist(?) WHERE stop_id = ? AND served AND (NOT done OR uncurated))",
            Boolean.class, municipality, stopId));
        nameOverview.updateAndGet(o -> {
            if (o == null || o.todo().contains(stopId) == todo) return o;
            List<Long> ids = new ArrayList<>(o.todo());
            if (todo) ids.add(stopId); else ids.remove((Long) stopId);
            return new Locality.NameOverview(o.at(), o.municipalities(), ids);
        });
        return new Locality.NameTodo(stopId, todo);
    }

    /** Eén gemeente, altijd vers (~0,6 s); alleen bediende haltes, zoals het overzicht telt. */
    public List<Locality.NameStop> findNameStops(String municipality) {
        return jdbc.query("""
            SELECT stop_id, name, new_name, done, reasons, quay_ids, operators
            FROM geocoding.stop_locality_name_worklist(?) WHERE served ORDER BY done, reasons, name, stop_id
            """, (rs, n) -> new Locality.NameStop(rs.getLong("stop_id"), rs.getString("name"), rs.getString("new_name"),
                rs.getBoolean("done"), Arrays.asList((String[]) rs.getArray("reasons").getArray()),
                Arrays.asList((Long[]) rs.getArray("quay_ids").getArray()), Arrays.asList((String[]) rs.getArray("operators").getArray())),
            municipality);
    }

    private Locality.Issue issue(ResultSet rs, int n) throws SQLException {
        return new Locality.Issue(rs.getLong("id"), rs.getString("path"), rs.getString("locality"), rs.getString("reason"), rs.getLong("total"));
    }
}
