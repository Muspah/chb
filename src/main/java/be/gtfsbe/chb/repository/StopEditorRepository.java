package be.gtfsbe.chb.repository;

import be.gtfsbe.chb.dto.CreateStopRequest;
import be.gtfsbe.chb.dto.Epiap;
import be.gtfsbe.chb.dto.GroupStopsRequest;
import be.gtfsbe.chb.dto.Locality;
import be.gtfsbe.chb.dto.UpdateStopRequest;
import be.gtfsbe.chb.service.EditorTransactionRunner;
import be.gtfsbe.chb.web.CuratorActionException;
import be.gtfsbe.chb.web.InvalidRequestException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/**
 * Alle schrijfoperaties, enkel aangeroepen vanuit beveiligde endpoints, via de chb_editor-pool en
 * altijd binnen een transactie die eerst {@code app.current_user} zet
 * ({@link EditorTransactionRunner}, build-instruction.md §2, §5, §6).
 *
 * <p>Elke actie is exact één aanroep van een curator-functie in de database (ndov-repo, V110,
 * {@code chb.create_stop_place} e.a.): validatie, dubbele-naam-guard, zwaartepunt, soft-delete-
 * voorwaarden en het {@code reviewed_at}-tijdstip (database-tijd, issue #8) zitten dáár, atomair
 * met de schrijfactie. Geweigerde acties komen als {@code CuratorActionException} uit
 * {@link EditorTransactionRunner#runAs}. De {@code ?::type}-casts zijn nodig omdat de JDBC-driver
 * een {@code Double}/{@code null} anders niet aan de functiesignatuur (numeric/bigint) kan koppelen.
 */
@Repository
public class StopEditorRepository {

    /** Eentalige gebieden: daar is stop.name van een general de naam in de gebiedstaal. */
    private static final Set<String> REGION_LANGUAGES = Set.of("nl", "fr", "de");

    /** Zoals StopNames.UNUSABLE_REASONS in ndov: redenen waarop de exports hard falen. */
    private static final Set<String> UNUSABLE_REASONS = Set.of("bare_code", "general_region_unknown",
        "general_no_language", "general_no_region_language", "bru_disagree");

    /** Zelfde sleutelpatroon als de curated-CTE's in chb.quay_names / chb.stop_names. */
    private static final Pattern NAME_KEY = Pattern.compile("^name_([a-z]{2,3})$");

    private final EditorTransactionRunner runner;
    private final StopNameCache names;

    public StopEditorRepository(EditorTransactionRunner runner, StopNameCache names) {
        this.runner = runner;
        this.names = names;
    }

    public long createStop(String currentUser, CreateStopRequest r) {
        return runner.runAs(currentUser, jdbc -> jdbc.queryForObject(
            "SELECT chb.create_stop_place(?, ?, ?::bigint, ?::numeric, ?::numeric, ?)", Long.class,
            r.name(), r.stopType(), r.parentId(), r.lat(), r.lon(), r.allowDuplicateName()));
    }

    public void updateStop(String currentUser, long id, UpdateStopRequest r) {
        runner.runAs(currentUser, jdbc -> {
            String oldName = jdbc.query("SELECT name FROM chb.stop WHERE id = ? AND kind = 'general'",
                rs -> rs.next() ? rs.getString(1) : null, id);
            Long[] stops = stopsOf(jdbc, id, r.parentId());  // a quay move touches its old and its new StopPlace
            Set<String> brokenBefore = unusableNames(jdbc, stops).keySet();
            jdbc.query("SELECT chb.update_stop(?, ?, ?, ?, ?::bigint)", rs -> { },
                id, r.name(), r.stopType(), r.publicCode(), r.parentId());
            Long[] after = java.util.stream.Stream.concat(java.util.Arrays.stream(stops),
                java.util.Arrays.stream(stopsOf(jdbc, id, r.parentId()))).distinct().toArray(Long[]::new);
            failIfNamesBroken(jdbc, after, brokenBefore);
            if (oldName != null && r.name() != null && !oldName.equals(r.name().strip())) {
                ensureGeneralName(jdbc, id, r.name().strip());
            }
            return null;
        });
    }

    public void setLocation(String currentUser, long id, double lat, double lon) {
        call(currentUser, "SELECT chb.set_location(?, ?::numeric, ?::numeric)", id, lat, lon);
    }

    public void resetLocation(String currentUser, long id) {
        call(currentUser, "SELECT chb.reset_location(?)", id);
    }

    public void upsertAttribute(String currentUser, long stopId, String key, String value) {
        callGuarded(currentUser, key, stopId, "SELECT chb.set_attribute(?, ?, ?)", stopId, key, value);
        Matcher m = NAME_KEY.matcher(key);
        if (m.matches() && value != null && !value.isEmpty()) {
            names.putCuratedName(stopId, m.group(1), value);
        }
    }

    public void deleteAttribute(String currentUser, long stopId, String key) {
        callGuarded(currentUser, key, stopId, "SELECT chb.delete_attribute(?, ?)", stopId, key);
    }

    /**
     * Plaats en kale naam van een quay (Muspah/ndov#227): locality_code, bare_name_{lang} en name_{lang} samen of geen
     * van drie. Alleen name_{lang} wijzigen zou de nachtelijke sync de afgeleide kale naam laten wissen.
     */
    public void setLocalityName(String currentUser, long quayId, String code, String lang, String name) {
        if (code == null || code.isBlank() || name == null || name.isBlank() || lang == null || !REGION_LANGUAGES.contains(lang)) {
            throw new InvalidRequestException("Plaats, taal (nl, fr of de) en kale naam zijn verplicht.");
        }
        String bare = name.strip();
        runner.runAs(currentUser, jdbc -> {
            Long[] stops = stopsOf(jdbc, quayId);
            Set<String> brokenBefore = unusableNames(jdbc, stops).keySet();
            for (String[] kv : new String[][] {{"locality_code", code}, {"bare_name_" + lang, bare}, {"name_" + lang, bare}}) {
                jdbc.query("SELECT chb.set_attribute(?, ?, ?)", rs -> { }, quayId, kv[0], kv[1]);
            }
            failIfNamesBroken(jdbc, stops, brokenBefore);
            return null;
        });
        names.putCuratedName(quayId, lang, bare);
    }

    /** Plaatsnamen (ndov V221): de functies weigeren een onbekende code, een andere taal, een lege naam (UC002/UC008). */
    public void setPlaceName(String currentUser, String code, String lang, String name) {
        call(currentUser, "SELECT geocoding.set_place_name(?, ?, ?)", code, lang, name);
    }

    /** Weigert een niet-gecureerde naam; zet een vervangen geïmporteerde naam terug. */
    public void deletePlaceName(String currentUser, String code, String lang) {
        call(currentUser, "SELECT geocoding.delete_place_name(?, ?)", code, lang);
    }

    /**
     * Voorvoegselbeslissing (ndov V223/V280); de functies weigeren een onbekende plaats, andere beslissing, leeg voorvoegsel of
     * een accept zonder plaats. Een nieuw gehucht en de beslissing gaan in één transactie: samen of geen van beide.
     */
    public long setLocalityPrefix(String currentUser, Locality.PrefixDecisionRequest r) {
        Locality.NewPlace place = r.newPlace();
        if (place != null && (r.localityCode() != null || !"accept".equals(r.decision()))) {
            throw new InvalidRequestException("Een nieuwe plaats hoort alleen bij accepteren, zonder bestaande plaats.");
        }
        return runner.runAs(currentUser, jdbc -> {
            String locality = r.localityCode();
            if (place != null) {
                Map<String, String> names = place.names() == null ? Map.of() : place.names();
                locality = jdbc.queryForObject("SELECT geocoding.create_hamlet(jsonb_strip_nulls(jsonb_build_object("
                        + "'nl', ?::text, 'fr', ?::text, 'de', ?::text)), ?::float8, ?::float8, ?, ?)", String.class,
                    names.get("nl"), names.get("fr"), names.get("de"), place.lon(), place.lat(), place.sourceNote(), place.wikidataId());
            }
            return jdbc.queryForObject("SELECT geocoding.set_locality_prefix(?, ?, ?, ?, ?)",
                Long.class, r.prefix(), r.placeCode(), r.decision(), r.note(), locality);
        });
    }

    public void deleteLocalityPrefix(String currentUser, long id) {
        call(currentUser, "SELECT geocoding.delete_locality_prefix(?)", id);
    }

    /** "Nagekeken": de database zet zelf het tijdstip, de waarde die hier meegaat wordt genegeerd. */
    public void markReviewed(String currentUser, long id) {
        call(currentUser, "SELECT chb.set_attribute(?, 'reviewed_at', NULL)", id);
    }

    public void unmarkReviewed(String currentUser, long id) {
        call(currentUser, "SELECT chb.delete_attribute(?, 'reviewed_at')", id);
    }

    /** Quay → quay (het bronnen-duplicaat-geval); voor "dezelfde plek, aparte perrons" is er {@link #groupStops}. */
    public void mergeQuays(String currentUser, long sourceId, long targetId) {
        runner.runAs(currentUser, jdbc -> {
            Long[] stops = stopsOf(jdbc, sourceId, targetId);
            Set<String> brokenBefore = unusableNames(jdbc, stops).keySet();
            jdbc.query("SELECT chb.merge_quays(?, ?)", rs -> { }, sourceId, targetId);
            failIfNamesBroken(jdbc, stops, brokenBefore);
            return null;
        });
    }

    public long groupStops(String currentUser, GroupStopsRequest r) {
        // Array-literal als tekst i.p.v. java.sql.Array: geen connectiegebonden object nodig; een null-element
        // ("null" in het literal) wordt door de database als UC008 geweigerd.
        String ids = r.stopIds() == null ? null
            : r.stopIds().stream().map(String::valueOf).collect(Collectors.joining(",", "{", "}"));
        return runner.runAs(currentUser, jdbc -> {
            // Quay level: the StopPlaces the quays come from, read before group_stops moves them (and merges the wrappers).
            String sourceStops = jdbc.queryForObject(
                "SELECT coalesce(array_agg(DISTINCT stop_id), '{}')::text FROM chb.quay WHERE id = ANY (?::bigint[])", String.class, ids);
            long id = jdbc.queryForObject(
                "SELECT chb.group_stops(?, ?, ?::numeric, ?::numeric, ?::bigint[], ?)", Long.class,
                r.name(), r.stopType(), r.lat(), r.lon(), ids, r.allowDuplicateName());
            if (Boolean.TRUE.equals(jdbc.queryForObject("SELECT kind = 'general' FROM chb.stop WHERE id = ?", Boolean.class, id))) {
                ensureGeneralName(jdbc, id, r.name().strip());
            } else {
                inheritNames(jdbc, id, sourceStops, r.name().strip());
                failIfNamesBroken(jdbc, new Long[] {id}, Set.of());
            }
            return id;
        });
    }

    /**
     * Issue #28: een general krijgt zijn naam per taal niet uit stop.name; zonder name_<taal> geeft
     * chb.stop_names general_no_language en weigert de volgende export (StopNames, ndov). Na aanmaken of
     * hernoemen, in dezelfde transactie: in een eentalig gebied (nl/fr/de) wordt name_<gebiedstaal> de nieuwe
     * naam. Elders (bru: fr én nl, dg, gemengd) kan de viewer die niet raden; geeft stop_names dan een reden
     * waarop de export faalt, dan wordt de actie geweigerd (rollback) met dezelfde boodschap.
     */
    private static void ensureGeneralName(JdbcTemplate jdbc, long id, String name) {
        // Taalgebied zoals quay_ctx in chb.stop_names, maar alleen over de quays van de kinderen: ms i.p.v. de hele view.
        String region = jdbc.queryForObject("""
            SELECT CASE WHEN count(DISTINCT r) > 1 THEN 'mixed' ELSE min(r) END
            FROM (SELECT chb.language_region(m.value::jsonb) AS r
                  FROM chb.stop c
                  JOIN chb.quay q ON q.stop_id = c.id AND q.merged_into_id IS NULL AND q.disabled_at IS NULL
                  LEFT JOIN chb.quay_attribute m ON m.quay_id = q.id AND m.key = '_resolved_meta'
                  WHERE c.parent_id = ? AND c.merged_into_id IS NULL AND c.disabled_at IS NULL) x""", String.class, id);
        if (REGION_LANGUAGES.contains(region)) {
            jdbc.query("SELECT chb.set_attribute(?, ?, ?)", rs -> { }, id, "name_" + region, name);
            return;
        }
        if (!Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM chb.stop WHERE parent_id = ? AND merged_into_id IS NULL AND disabled_at IS NULL)",
                Boolean.class, id))) {
            return;  // zonder live kinderen slaat de export hem over
        }
        // Per id in ms sinds ndov V194 (#185); de namen-overeenkomst blijft daardoor op één plek.
        Map<String, Object> n = jdbc.queryForMap(
            "SELECT name_reason, default_name FROM chb.stop_names WHERE stop_id = ?", id);
        String reason = (String) n.get("name_reason");
        String defaultName = (String) n.get("default_name");
        boolean unusable = defaultName == null || defaultName.isBlank() || (reason != null && UNUSABLE_REASONS.contains(reason));
        if (unusable) {
            throw new CuratorActionException(HttpStatus.BAD_REQUEST, "UC008",
                "Geen bruikbare standaardnaam voor deze general (" + reason + "): de export zou weigeren.",
                "Taalgebied " + (region == null ? "onbekend" : region) + ". Geef de kinderen eerst dezelfde name_<taal>"
                    + " (Brussel: name_fr én name_nl) en probeer dan opnieuw.", null, null);
        }
    }

    /**
     * A new monomodal StopPlace (group_stops) has no name_<lang>; in Brussels chb.stop_names then gives bru_disagree
     * as soon as its quays disagree (STIB vs De Lijn) and both exports refuse (2026-12-21: 20 stops). Take name_<lang>
     * from the StopPlaces its quays came from, but only a value that is literally the typed name or one of its
     * " / " parts ("Carrefour Stalle / Kruispunt Stalle", "Bervoets"), and only when that leaves one value per
     * language: never a guess. Anything else is left to {@link #failIfNamesBroken}.
     */
    private static void inheritNames(JdbcTemplate jdbc, long id, String sourceStops, String name) {
        jdbc.query("""
            SELECT chb.set_attribute(?, key, min(value)) FROM chb.stop_attribute
            WHERE stop_id = ANY (?::bigint[]) AND key ~ '^name_[a-z]{2,3}$'
              AND value = ANY (string_to_array(?, ' / ') || ?::text)
            GROUP BY key HAVING count(DISTINCT value) = 1""", rs -> { }, id, sourceStops, name, name);
    }

    /** The StopPlaces these ids are or hang under (a quay -> its StopPlace); nulls and unknown ids drop out. */
    private static Long[] stopsOf(JdbcTemplate jdbc, Long... ids) {
        String in = java.util.Arrays.stream(ids).filter(java.util.Objects::nonNull).map(String::valueOf)
            .collect(Collectors.joining(",", "{", "}"));
        List<Long> out = jdbc.queryForList("""
            SELECT DISTINCT coalesce(s.id, q.stop_id) FROM unnest(?::bigint[]) x(id)
            LEFT JOIN chb.stop s ON s.id = x.id LEFT JOIN chb.quay q ON q.id = x.id
            WHERE coalesce(s.id, q.stop_id) IS NOT NULL""", Long.class, in);
        return out.toArray(new Long[0]);
    }

    /**
     * Live StopPlaces among {@code stops}, and the live quays under them (or under their children), whose name the
     * exports refuse (ndov StopNames.read over chb.stop_names / chb.quay_names), keyed "StopPlace id" / "Quay id".
     */
    private static Map<String, String> unusableNames(JdbcTemplate jdbc, Long[] stops) {
        Map<String, String> out = new java.util.TreeMap<>();
        if (stops.length == 0) return out;
        String in = java.util.Arrays.stream(stops).map(String::valueOf).collect(Collectors.joining(",", "{", "}"));
        String reasons = UNUSABLE_REASONS.stream().collect(Collectors.joining(",", "{", "}"));
        jdbc.query("""
            SELECT 'StopPlace ' || x.id, coalesce(n.name_reason, 'no_default_name') FROM unnest(?::bigint[]) x(id)
            LEFT JOIN chb.stop_names n ON n.stop_id = x.id
            WHERE (n.default_name IS NULL OR btrim(n.default_name) = '' OR n.name_reason = ANY (?::text[]))
              AND EXISTS (SELECT 1 FROM chb.stop c
                          JOIN chb.quay q ON q.stop_id = c.id AND q.merged_into_id IS NULL AND q.disabled_at IS NULL
                          WHERE (c.id = x.id OR c.parent_id = x.id) AND c.merged_into_id IS NULL AND c.disabled_at IS NULL)
            UNION ALL
            SELECT 'Quay ' || q.id, coalesce(n.name_reason, 'no_default_name') FROM chb.quay q
            JOIN chb.stop c ON c.id = q.stop_id
            LEFT JOIN chb.quay_names n ON n.quay_id = q.id
            WHERE (c.id = ANY (?::bigint[]) OR c.parent_id = ANY (?::bigint[]))
              AND q.merged_into_id IS NULL AND q.disabled_at IS NULL
              AND (n.default_name IS NULL OR btrim(n.default_name) = '' OR n.name_reason = ANY (?::text[]))""",
            rs -> { out.put(rs.getString(1), rs.getString(2)); }, in, reasons, in, in, reasons);
        return out;
    }

    /**
     * No action may leave a live StopPlace or quay with a name the exports refuse, unless it was already so (then the
     * curator is mid-repair, one language at a time): roll back with the reason instead of failing the next export.
     */
    private static void failIfNamesBroken(JdbcTemplate jdbc, Long[] stops, Set<String> brokenBefore) {
        Map<String, String> broken = unusableNames(jdbc, stops);
        broken.keySet().removeAll(brokenBefore);
        if (!broken.isEmpty()) {
            String first = broken.keySet().iterator().next();
            throw new CuratorActionException(HttpStatus.BAD_REQUEST, "UC008",
                "Geen bruikbare naam meer voor " + broken + ": de export zou weigeren.",
                "Zet eerst name_<taal> (Brussel: name_fr én name_nl) op de betrokken StopPlace of quay. Bij groeperen: op"
                    + " een bronhalte, en geef de nieuwe halte als naam \"fr / nl\" of één naam voor beide talen; die neemt"
                    + " hij dan over.", Long.valueOf(first.substring(first.indexOf(' ') + 1)), null);
        }
    }

    /** Like {@link #call}, but a name_<lang> change is checked by {@link #failIfNamesBroken}. */
    private void callGuarded(String currentUser, String key, long id, String sql, Object... args) {
        if (!NAME_KEY.matcher(key == null ? "" : key).matches()) {
            call(currentUser, sql, args);
            return;
        }
        runner.runAs(currentUser, jdbc -> {
            Long[] stops = stopsOf(jdbc, id);
            Set<String> brokenBefore = unusableNames(jdbc, stops).keySet();
            jdbc.query(sql, rs -> { }, args);
            failIfNamesBroken(jdbc, stops, brokenBefore);
            return null;
        });
    }

    public void recomputeLocation(String currentUser, long id) {
        call(currentUser, "SELECT chb.recompute_location(?)", id);
    }

    public void softDeleteStop(String currentUser, long id) {
        call(currentUser, "SELECT chb.soft_delete_stop(?)", id);
    }

    public void restoreStop(String currentUser, long id) {
        call(currentUser, "SELECT chb.restore_stop(?)", id);
    }

    /** Wrapper → curated StopPlace met een eigen (verplichte) naam. */
    public void promoteWrapper(String currentUser, long id, String name) {
        call(currentUser, "SELECT chb.promote_wrapper(?, ?)", id, name);
    }

    /** Externe id (ndov V193, chb#31) aan een StopPlace of Quay; regex, niveau en uniciteit bewaakt de database. */
    public long addIdentifier(String currentUser, long objectId, String scheme, String value, String note) {
        String normalized = normalizeIdentifier(scheme, value);
        return runner.runAs(currentUser, jdbc -> jdbc.queryForObject(
            "SELECT chb.add_identifier(?, ?, ?, ?)", Long.class, scheme, normalized, objectId, note));
    }

    private static final java.util.regex.Pattern NL_CHB_QUAY_FORMS =
        java.util.regex.Pattern.compile("^[A-Z]{2}:(?:Q|CHB:Quay):([0-9A-Za-z_]+)$");
    private static final java.util.regex.Pattern NL_CHB_STOP_PLACE_FORMS =
        java.util.regex.Pattern.compile("^NL:(?:S|CHB:StopPlace):([0-9A-Za-z_]+)$");

    /**
     * nl_chb_quay bewaart de code na 'Quay:' (72790005). Een curator plakt vaak de quaycode uit het NL CHB (NL:Q:72790005)
     * of het volledige id (NL:CHB:Quay:72790005): die worden de code. Het land valt weg: dat volgt uit het NL CHB zelf
     * (BE:Q/NL:Q hebben elk hun eigen code). Al het andere gaat ongewijzigd naar de database, die het valideert.
     */
    static String normalizeIdentifier(String scheme, String value) {
        if (value == null) return null;
        String v = value.strip();
        if ("nl_chb_quay".equals(scheme)) {
            java.util.regex.Matcher m = NL_CHB_QUAY_FORMS.matcher(v);
            if (m.matches()) return m.group(1);
        }
        // nl_chb_stop_place (ndov V243): NL:S:mtbl / NL:CHB:StopPlace:mtbl -> mtbl (NL only: the link is to an NL station)
        if ("nl_chb_stop_place".equals(scheme)) {
            java.util.regex.Matcher m = NL_CHB_STOP_PLACE_FORMS.matcher(v);
            if (m.matches()) return m.group(1);
        }
        return v;
    }

    public void removeIdentifier(String currentUser, long identifierId) {
        call(currentUser, "SELECT chb.remove_identifier(?)", identifierId);
    }

    /** Curated EPIAP-waarde (ndov V230); datatype, verplichte note en datum controleert de database (UC008). */
    public void setCuratedProperty(String currentUser, long elementId, String key, String value, java.time.LocalDate observedAt, String note) {
        runner.runAs(currentUser, jdbc -> {
            // Een key die de stop-export niet schrijft, laat die 's nachts hard falen (ndov EpiapData): hier al weigeren.
            String netexClass = jdbc.queryForObject("SELECT chb.epiap_element_class(?)", String.class, elementId);
            if (netexClass != null && !Epiap.exported(netexClass, key)) {
                throw new InvalidRequestException(key + " on a " + netexClass + " is not written by the stop export yet");
            }
            jdbc.query("SELECT chb.set_curated_property(?, ?, ?, ?, ?)", rs -> { }, elementId, key, value, observedAt, note);
            return null;
        });
    }

    public void deleteCuratedProperty(String currentUser, long elementId, String key) {
        call(currentUser, "SELECT chb.delete_curated_property(?, ?)", elementId, key);
    }

    private void call(String currentUser, String sql, Object... args) {
        runner.runAs(currentUser, jdbc -> {
            jdbc.query(sql, rs -> { }, args);
            return null;
        });
    }
}
