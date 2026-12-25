package be.gtfsbe.chb.dto;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;

/**
 * Plaats van een quay uit geocoding.quay_locality_effective (ndov V220, #227): gecureerd boven afgeleid, met bron.
 * {@code reason}: per taal 'nl=place_match fr=neighbour_match', of voor de hele quay 'no_name' / 'no_place'.
 * {@code error}: een gecureerde code die geen deelgemeente of gehucht is ({@code label} is dan null).
 * {@code publishedCode} (ndov V276): gecureerd, anders de plaats die de vervoerder in de naam noemt, anders de ligging.
 * {@code bareNames}/{@code bareNameSources}: {taal: kale naam} / {taal: curated|derived}, alleen gezette talen.
 */
public record Locality(String code, String source, String label, String error, String reason,
                       Map<String, String> bareNames, Map<String, String> bareNameSources, String publishedCode) {

    /**
     * Antwoord van /api/stops/{id}/locality. Quay: {@code quay} (null = geen rij in de view) en, voor een curator,
     * {@code options}. StopPlace: {@code quays}. {@code readError}: de view was niet te lezen (bv. geen rechten);
     * de rest is dan leeg, en het paneel toont de fout in plaats van "geen plaatsgegevens".
     */
    public record Info(Locality quay, List<Option> options, List<QuayPlace> quays, String readError) {
    }

    /** Plaats en kale naam in één taal, samen opgeslagen: zet locality_code, bare_name_{lang} en name_{lang}. */
    public record NameRequest(String code, String lang, String name) {
    }

    /** Keuze voor locality_code: een deelgemeente in of binnen 2 km van de quay of een gehucht binnen 4 km, gelabeld met geocoding.place_label. */
    public record Option(String code, String label) {
    }

    /** Plaats van een quay van een StopPlace; label is null bij een ongeldige gecureerde code. */
    public record QuayPlace(long quayId, String code, String label) {
    }

    /**
     * Een deelgemeente (of gemeente) met haar namen, voor het cureren van plaatsnamen (ndov V221).
     * {@code languages}: de talen waarin ze een naam hoort te hebben. {@code geojson}: de polygoon (vereenvoudigd), voor een gehucht een
     * cirkel om het punt.
     * {@code sampleQuays}: enkele quays met deze plaats, als voorbeeld.
     */
    public record Place(String code, String kind, String label, List<String> languages, String statbelNameNl,
                        String statbelNameFr, String parentCode, String parentLabel, List<PlaceName> names,
                        List<SampleQuay> sampleQuays, long quayCount, String geojson) {
    }

    public record PlaceName(String lang, String name, String source, String curatedBy, OffsetDateTime curatedAt,
                            String replacedName, String replacedSource) {
    }

    public record SampleQuay(long id, String name) {
    }

    /** Werklijst geocoding.topographic_place_missing_name, per plaats de ontbrekende talen samen. */
    public record MissingName(String code, List<String> langs, String statbelName, String parentName, long quayCount) {
    }

    /**
     * geocoding.locality_prefix_worklist (ndov V223): onherkend voorvoegsel per vervoerder en deelgemeente. Een beslissing
     * geldt voor de deelgemeente ({@code subCode}) of de hele gemeente ({@code municipalityCode}).
     */
    public record PrefixCandidate(String operator, String prefix, String subCode, String subLabel, String municipalityCode,
                                  String municipalityLabel, long quays, List<String> examples, List<Long> quayIds) {
    }

    /** geocoding.locality_prefix: een genomen beslissing (accept | reject). */
    public record PrefixDecision(long id, String prefix, String placeCode, String placeLabel, String decision, String note,
                                 String curatedBy, OffsetDateTime curatedAt) {
    }

    public record PrefixDecisionRequest(String prefix, String placeCode, String decision, String note) {
    }

    /** geocoding.municipality_locality_name_status (ndov V269): bediende StopPlaces per gemeente; {@code done} van {@code stops}. */
    public record NameStatus(String code, String label, long stops, long done) {
    }

    /**
     * {@code at}: wanneer gerekend; het overzicht kost ~20 s en wordt bewaard. {@code todo}: de StopPlaces
     * voor de kaartlaag: niet klaar, of niet volledig door een curator gesplitst (dus ook de automatisch gesplitste).
     */
    public record NameOverview(OffsetDateTime at, List<NameStatus> municipalities, List<Long> todo) {
    }

    /** Of deze StopPlace nu nog op die kaartlaag hoort, vers gerekend. */
    public record NameTodo(long stopId, boolean todo) {
    }

    /**
     * Rij van geocoding.stop_locality_name_worklist (ndov V269): {@code newName} zoals GTFS hem schrijft ("Leuven, Station"),
     * of null met de {@code reasons} en de quays die een blik vragen.
     */
    public record NameStop(long stopId, String name, String newName, boolean done, List<String> reasons, List<Long> quayIds,
                           List<String> operators) {
    }

    /** Rij van een plaats-werklijst: een quay of (kind split) een StopPlace; {@code total} op elke rij hetzelfde. */
    public record Issue(long id, String path, String locality, String reason, long total) {
    }
}
