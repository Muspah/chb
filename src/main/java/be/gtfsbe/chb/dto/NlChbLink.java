package be.gtfsbe.chb.dto;

import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.List;

/**
 * Rij van chb.nl_chb_link (ndov V225, chb#35): waar een koppeling met het Nederlandse CHB geldt.
 * {@code state}: active | lapsed | ambiguous | missing. {@code uses}: psa en/of accessibility.
 * {@code export} (ndov V237/V241/V273): nl_quay | nl_station | be_spr_fallback | be_spr_alerted | left_out | cross_ref | be_spr.
 * {@code nlStationId}/{@code uic}/{@code uicCount} (V241): het NL CHB-treinstation waarin ons perron komt, en de UIC('s).
 * {@code stationSource} (V243): curated (nl_chb_stop_place op de StopPlace) | uic; {@code stationLink}/{@code stationLinkStatus}:
 * de gecureerde waarde en wat het NL CHB ervan zegt.
 * {@code servedBy}: onze feeds en de NL-data-eigenaars die de quay bedienen; {@code nlSprRefs}: NL-ritten via ons BE:SPR-id.
 * {@code nlPlatformId} (V257): het EPIAP-perron dat de export voor een treinperron schrijft (op perroncode, zonder koppeling);
 * {@code nlInEpiap}: de gekoppelde NL-quay staat in de NeTEx van het NL CHB (anders be_spr_fallback).
 * {@code values}: de element_property-waarden met bron nlchb, alleen in het haltedetail (overzicht: leeg).
 */
public record NlChbLink(long quayId, long stopId, String quayName, String transportMode, boolean served, boolean onNlSoil,
                        String state, List<String> uses, List<String> nlchbKeys, long links, String nlQuayCode,
                        String linkOrigin, String nlQuayId, String nlStopPlaceId, String nlCountry, String nlStatus,
                        String nlName, BigDecimal distanceM, List<String> servedBy, int nlJourneys,
                        int nlSprRefs, String export, String nlStationId, String uic, int uicCount,
                        String stationSource, String stationLink, String stationLinkStatus, String nlPlatformId,
                        boolean nlInEpiap, List<Value> values) {

    public record Value(String key, String value, LocalDate observedAt) {
    }

    public NlChbLink withValues(List<Value> values) {
        return new NlChbLink(quayId, stopId, quayName, transportMode, served, onNlSoil, state, uses, nlchbKeys, links,
            nlQuayCode, linkOrigin, nlQuayId, nlStopPlaceId, nlCountry, nlStatus, nlName, distanceM, servedBy, nlJourneys,
            nlSprRefs, export, nlStationId, uic, uicCount, stationSource, stationLink, stationLinkStatus, nlPlatformId, nlInEpiap, values);
    }
}
