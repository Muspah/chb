package be.gtfsbe.chb.dto;

import java.util.List;

/**
 * Rij van chb.stop_alias_worklist (ndov V266, ndov#251): een naam die een vervoerder in {@code lang} gebruikt en die
 * afwijkt van de gepubliceerde naam. {@code alias}: wat nu als alias_&lt;lang&gt; staat; {@code dismissed}: door een
 * curator als "geen alias" beoordeeld (not_alias_&lt;lang&gt;, ndov V267).
 */
public record StopAliasItem(long stopId, String name, String lang, String published, String candidate,
                            List<String> operators, String sourceName, String alias, boolean dismissed) {
}
