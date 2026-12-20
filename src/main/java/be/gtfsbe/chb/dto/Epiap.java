package be.gtfsbe.chb.dto;

import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

/** Toegankelijkheid per bron (ndov V228-V230, chb#36). Lijsten van waarden als "bron|waarde|datum", zoals de namencache: geen JSON-parser. */
public final class Epiap {

    private Epiap() {
    }

    // Keys die de stop-export (ndov EpiapData) schrijft; een andere key in chb.element_property laat de export hard falen.
    // ponytail: kopie van EpiapData.LIMITATIONS/ENVIRONMENT/FACILITY_LISTS/QUAY_*/ELEMENT_KEYS, mee aanpassen als die groeit.
    private static final List<String> LIMITATIONS = List.of("WheelchairAccess", "StepFreeAccess", "StairFreeAccess",
        "EscalatorFreeAccess", "LiftFreeAccess", "RampFreeAccess", "LevelAccessIntoVehicle", "AudibleSignalsAvailable",
        "VisualSignsAvailable", "TactileGuidanceAvailable", "GuideDogAccess");
    private static final List<String> ENVIRONMENT = List.of("PublicUse", "Covered", "Gated", "Lighting",
        "AllAreasWheelchairAccessible", "PersonCapacity");
    private static final List<String> FACILITY_LISTS = List.of("AccessibilityInfoFacilityList",
        "AssistanceFacilityList", "AccessibilityToolList", "CarServiceFacilityList", "CateringFacilityList",
        "ClimateControlList", "FamilyFacilityList", "LightingControlFacilityList", "MealFacilityList",
        "MedicalFacilityList", "MobilityFacilityList", "NuisanceFacilityList", "PassengerCommsFacilityList",
        "PassengerInformationEquipmentList", "PassengerInformationFacilityList", "RetailFacilityList",
        "SafetyFacilityList", "SanitaryFacilityList", "TicketingFacilityList", "TicketingServiceFacilityList",
        "AccessFacilityList", "EmergencyServiceList", "HireFacilityList", "LuggageLockerFacilityList",
        "LuggageServiceFacilityList", "MoneyFacilityList", "ParkingFacilityList");

    /** Per NeTEx-klasse de keys die de export schrijft, in XSD-volgorde (= volgorde in het paneel). */
    public static final Map<String, List<String>> EXPORT_KEYS = Map.of(
        "StopPlace", Stream.of(LIMITATIONS, ENVIRONMENT, FACILITY_LISTS).flatMap(List::stream).toList(),
        "Quay", Stream.of(LIMITATIONS, ENVIRONMENT, List.of("Length", "Width", "PlatformHeight", "EdgeToTrackCenterDistance"),
            FACILITY_LISTS).flatMap(List::stream).toList(),
        "BoardingPosition", Stream.concat(LIMITATIONS.stream(), Stream.of("BoardingPositionType")).toList(),
        "RampEquipment", List.of("Width", "Length"),
        "LiftEquipment", List.of(),
        "PassengerInformationEquipment", List.of("PassengerInformationEquipmentList"));

    public static boolean exported(String netexClass, String key) {
        return EXPORT_KEYS.getOrDefault(netexClass, List.of()).contains(key);
    }

    /**
     * Rij van chb.epiap_conflict. {@code candidates}: "bron|waarde|observed_at", beste rang eerst.
     * {@code operators}: "source_schema|feed stop_id" van de quay (StopPlace: van zijn live quays), zonder bmc_*.
     * {@code curated*}: de curated rij als die er is (een opgeloste conflict blijft zichtbaar met publishedSource curated).
     */
    public record Conflict(long elementId, String netexClass, String key, String kind, List<String> candidates,
                           String publishedValue, String publishedSource, String name, List<String> operators,
                           String curatedNote, LocalDate curatedObservedAt, String curatedBy) {
    }

    /** Rij van chb.epiap_curation_check: {@code reason} stale | superfluous; {@code others} als bij {@link Conflict#candidates}. */
    public record CurationCheck(long elementId, String netexClass, String key, String curatedValue, LocalDate curatedObservedAt,
                                String note, String reason, List<String> others, String name) {
    }

    /** Body van PUT /api/elements/{id}/curated/{key}: observedAt = datum van de controle, note = waarom (verplicht). */
    public record CuratedRequest(String value, LocalDate observedAt, String note) {
    }

    /** Uit chb.epiap_key, enkel {@link #EXPORT_KEYS}. */
    public record Key(String netexClass, String key, String datatype, List<String> enumValues, boolean minimal) {
    }

    /** De quay zelf (eerst) en zijn live site-elementen. */
    public record Element(long id, String netexClass) {
    }

    /** Eén bronwaarde, beste rang eerst; een lijst komma-gescheiden (zoals set_curated_property ze leest). */
    public record Value(long elementId, String key, String source, String value, LocalDate observedAt, String note, String updatedBy) {
    }

    /** GET /api/stops/{id}/epiap. {@code published}: key -> "waarde|bron" uit chb.epiap_limitation_own (alleen limitations van de quay). */
    public record QuayPanel(List<Key> keys, List<Element> elements, List<Value> values, Map<String, String> published) {
    }
}
