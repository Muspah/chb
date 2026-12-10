package be.gtfsbe.chb.dto;

/**
 * Rij van chb.export_hidden_worklist (ndov V233, chb#38): een gemarkeerde quay ({@code reason} gezet) of een
 * kandidaat op naam ({@code reason} null). {@code trips} > 0: bediend, dus de markering heeft geen effect.
 */
public record ExportHiddenItem(long quayId, long stopId, String name, String reason, long trips) {
}
