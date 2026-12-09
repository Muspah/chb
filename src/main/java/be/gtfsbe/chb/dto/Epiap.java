package be.gtfsbe.chb.dto;

import java.time.LocalDate;
import java.util.List;

/** Toegankelijkheid per bron (ndov V228-V230, chb#36). Lijsten van waarden als "bron|waarde|datum", zoals de namencache: geen JSON-parser. */
public final class Epiap {

    private Epiap() {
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
}
