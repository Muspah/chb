package be.gtfsbe.chb.dto;

import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.List;

/**
 * Rij van chb.nl_chb_link (ndov V225, chb#35): waar een koppeling met het Nederlandse CHB geldt.
 * {@code state}: active | lapsed | ambiguous | missing. {@code uses}: psa en/of accessibility.
 * {@code values}: de element_property-waarden met bron nlchb, alleen in het haltedetail (overzicht: leeg).
 */
public record NlChbLink(long quayId, long stopId, String quayName, String transportMode, boolean served, boolean onNlSoil,
                        String state, List<String> uses, List<String> nlchbKeys, long links, String nlQuayCode,
                        String linkOrigin, String nlQuayId, String nlStopPlaceId, String nlCountry, String nlStatus,
                        String nlName, BigDecimal distanceM, List<Value> values) {

    public record Value(String key, String value, LocalDate observedAt) {
    }

    public NlChbLink withValues(List<Value> values) {
        return new NlChbLink(quayId, stopId, quayName, transportMode, served, onNlSoil, state, uses, nlchbKeys, links,
            nlQuayCode, linkOrigin, nlQuayId, nlStopPlaceId, nlCountry, nlStatus, nlName, distanceM, values);
    }
}
