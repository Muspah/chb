package be.gtfsbe.chb.dto;

import java.util.Map;

/**
 * Plaats van een quay uit geocoding.quay_locality_effective (ndov V220, #227): gecureerd boven afgeleid, met bron.
 * {@code reason}: per taal 'nl=place_match fr=neighbour_match', of voor de hele quay 'no_name' / 'no_place'.
 * {@code error}: een gecureerde code die geen deelgemeente is ({@code label} is dan null).
 * {@code bareNames}/{@code bareNameSources}: {taal: kale naam} / {taal: curated|derived}, alleen gezette talen.
 */
public record Locality(String code, String source, String label, String error, String reason,
                       Map<String, String> bareNames, Map<String, String> bareNameSources) {

    /** Keuze voor locality_code: een deelgemeente in of binnen 2 km van de quay, gelabeld met geocoding.place_label. */
    public record Option(String code, String label) {
    }

    /** Plaats van een quay van een StopPlace; label is null bij een ongeldige gecureerde code. */
    public record QuayPlace(long quayId, String code, String label) {
    }
}
