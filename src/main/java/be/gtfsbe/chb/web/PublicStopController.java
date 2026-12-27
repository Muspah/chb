package be.gtfsbe.chb.web;

import be.gtfsbe.chb.dto.BrusselsNames;
import be.gtfsbe.chb.dto.DuplicateNameGroup;
import be.gtfsbe.chb.dto.GroupCandidate;
import be.gtfsbe.chb.dto.DuplicateQuay;
import be.gtfsbe.chb.dto.Epiap;
import be.gtfsbe.chb.dto.IdentifierConflict;
import be.gtfsbe.chb.dto.IdentifierScheme;
import be.gtfsbe.chb.dto.IdentifierWorklistItem;
import be.gtfsbe.chb.dto.Locality;
import be.gtfsbe.chb.dto.RailUicWorklistItem;
import be.gtfsbe.chb.dto.UicConflict;
import be.gtfsbe.chb.dto.ModeMismatch;
import be.gtfsbe.chb.dto.MapBounds;
import be.gtfsbe.chb.dto.LocationSuspect;
import be.gtfsbe.chb.dto.MultimodeQuay;
import be.gtfsbe.chb.dto.StreetViewWorklistItem;
import be.gtfsbe.chb.dto.NameIssue;
import be.gtfsbe.chb.dto.ExportHiddenItem;
import be.gtfsbe.chb.dto.StopAliasItem;
import be.gtfsbe.chb.dto.NlChbLink;
import be.gtfsbe.chb.dto.QuayLine;
import be.gtfsbe.chb.dto.ReviewStats;
import be.gtfsbe.chb.dto.StopDetail;
import be.gtfsbe.chb.dto.StopHistoryEntry;
import be.gtfsbe.chb.dto.StopPlaceTypeOption;
import be.gtfsbe.chb.dto.StopSearchResult;
import be.gtfsbe.chb.dto.TecCityIssue;
import be.gtfsbe.chb.dto.UnreviewedStop;
import be.gtfsbe.chb.config.SecurityConfig;
import be.gtfsbe.chb.repository.LocalityRepository;
import be.gtfsbe.chb.repository.StopMapCache;
import be.gtfsbe.chb.repository.StopViewerRepository;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;
import java.util.Locale;

/**
 * Leest uitsluitend via de chb_viewer-pool ({@link StopViewerRepository}), zowel voor publieke
 * bezoekers als voor ingelogde gebruikers (build-instruction.md §5). Welke van deze routes
 * publiek zijn en welke een sessie vereisen (met name {@code /history}) staat vastgelegd in
 * {@link be.gtfsbe.chb.config.SecurityConfig}, niet in deze klasse.
 *
 * <p>{@code Locale} komt uit de {@code Accept-Language}-header, die {@code apiFetch()} op de UI-taal zet
 * (issue #2: namen in de UI-taal).
 */
@RestController
public class PublicStopController {

    private final StopViewerRepository repository;
    private final StopMapCache mapCache;
    private final LocalityRepository localities;

    public PublicStopController(StopViewerRepository repository, StopMapCache mapCache, LocalityRepository localities) {
        this.localities = localities;
        this.repository = repository;
        this.mapCache = mapCache;
    }

    /** Voor externe monitoring: 200 als de app draait en de database antwoordt, anders een fout. */
    @GetMapping("/api/health")
    public String health() {
        repository.ping();
        return "ok";
    }

    /** Alle kaartpunten in één keer, compact (zie {@link StopViewerRepository#findMapRows}). */
    @GetMapping("/api/stops")
    public ResponseEntity<byte[]> stops(Locale locale) {
        return mapResponse(mapCache.get(locale.getLanguage()));
    }

    // Groter mag niet: dit antwoord is niet gecachet, een heel-België-kader zou telkens de volle opbouw kosten.
    private static final double MAX_BBOX_DEGREES = 0.5;

    /** De rijen van {@link #stops} in een klein kader: de kaart ververst er de omgeving van een curatoractie mee. */
    @GetMapping("/api/stops/bbox")
    public Map<String, List<Object[]>> stopsInBox(@RequestParam double minLon, @RequestParam double minLat,
                                                             @RequestParam double maxLon, @RequestParam double maxLat,
                                                             Locale locale) {
        if (!(minLon < maxLon && minLat < maxLat) || maxLon - minLon > MAX_BBOX_DEGREES || maxLat - minLat > MAX_BBOX_DEGREES) {
            throw new InvalidRequestException("Ongeldig kader: min < max en hoogstens " + MAX_BBOX_DEGREES + " graden breed en hoog");
        }
        return Map.of("stops", repository.findMapRows(locale.getLanguage(), new MapBounds(minLon, minLat, maxLon, maxLat)));
    }

    @GetMapping("/api/stops/{id}")
    public StopDetail stop(@PathVariable long id, Locale locale) {
        return repository.findDetail(id, locale.getLanguage()).orElseThrow(() -> new StopNotFoundException(id));
    }

    @GetMapping("/api/search")
    public List<StopSearchResult> search(@RequestParam("q") String query, Locale locale) {
        if (query == null || query.isBlank()) {
            return List.of();
        }
        return repository.search(query, locale.getLanguage());
    }

    @GetMapping("/api/stop-place-types")
    public List<StopPlaceTypeOption> stopPlaceTypes() {
        return repository.findStopPlaceTypes();
    }

    /** Plaats (ndov V220): apart van /api/stops/{id}, zodat een leesfout het paneel niet breekt maar erin getoond wordt. */
    @GetMapping("/api/stops/{id}/locality")
    public Locality.Info locality(@PathVariable long id, Authentication auth) {
        if (!repository.exists(id)) {
            throw new StopNotFoundException(id);
        }
        // De keuzelijst voor locality_code alleen voor curatoren: bezoekers kunnen er niets mee.
        boolean curator = auth != null && auth.getAuthorities().stream()
            .anyMatch(a -> SecurityConfig.CURATOR_AUTHORITY.equals(a.getAuthority()));
        return localities.find(id, !localities.isStopPlace(id), curator);
    }

    /** NL CHB-koppeling (ndov V225, chb#35) van de quay of van de quays van de StopPlace; leeg = niet van toepassing. */
    @GetMapping("/api/stops/{id}/nl-chb")
    public List<NlChbLink> nlChb(@PathVariable long id) {
        return repository.findNlChbLinks(id);
    }

    /** Lijnen die de quay bedienen, met bestemming en rijperiode (ndov V232, chb#39); een StopPlace: leeg. */
    @GetMapping("/api/stops/{id}/epiap")
    public Epiap.QuayPanel epiap(@PathVariable long id) {
        return repository.findQuayEpiap(id).orElseThrow(() -> new StopNotFoundException(id));
    }

    @GetMapping("/api/stops/{id}/lines")
    public List<QuayLine> lines(@PathVariable long id) {
        if (!repository.exists(id)) {
            throw new StopNotFoundException(id);
        }
        return localities.isStopPlace(id) ? List.of() : repository.findQuayLines(id);
    }

    @GetMapping("/api/stops/{id}/history")
    public List<StopHistoryEntry> history(@PathVariable long id) {
        if (!repository.exists(id)) {
            throw new StopNotFoundException(id);
        }
        return repository.findHistory(id);
    }

    // --- Doorlichtingsrapport (curator-only, zie SecurityConfig) -------------------------------

    @GetMapping("/api/review/stats")
    public ReviewStats reviewStats() {
        return repository.reviewStats();
    }

    @GetMapping("/api/review/unreviewed")
    public List<UnreviewedStop> unreviewed(@RequestParam(name = "q", defaultValue = "") String query,
                                            @RequestParam(name = "limit", defaultValue = "50") int limit,
                                            @RequestParam(name = "offset", defaultValue = "0") int offset) {
        int cappedLimit = Math.min(Math.max(limit, 1), 200);
        return repository.findUnreviewed(query, cappedLimit, Math.max(offset, 0));
    }

    @GetMapping("/api/review/duplicate-names")
    public List<DuplicateNameGroup> duplicateNames(@RequestParam(name = "q", defaultValue = "") String query,
                                                     @RequestParam(name = "limit", defaultValue = "50") int limit,
                                                     @RequestParam(name = "offset", defaultValue = "0") int offset) {
        int cappedLimit = Math.min(Math.max(limit, 1), 200);
        return repository.findDuplicateNames(query, cappedLimit, Math.max(offset, 0));
    }

    @GetMapping("/api/review/name-issues")
    public List<NameIssue> nameIssues(@RequestParam(name = "reason") String reason,
                                      @RequestParam(name = "feed", defaultValue = "") String feed,
                                      @RequestParam(name = "limit", defaultValue = "50") int limit,
                                      @RequestParam(name = "offset", defaultValue = "0") int offset) {
        if (!StopViewerRepository.isNameIssueReason(reason)) {
            throw new InvalidRequestException("Onbekende reden: " + reason);
        }
        int cappedLimit = Math.min(Math.max(limit, 1), 200);
        return repository.findNameIssues(reason, feed, cappedLimit, Math.max(offset, 0));
    }

    @GetMapping("/api/review/tec-cities")
    public List<TecCityIssue> tecCities() {
        return repository.findTecCityIssues();
    }

    @GetMapping("/api/review/streetview")
    public List<StreetViewWorklistItem> streetViewUnconfirmed(@RequestParam(name = "q", defaultValue = "") String query,
                                                              @RequestParam(name = "limit", defaultValue = "50") int limit,
                                                              @RequestParam(name = "offset", defaultValue = "0") int offset) {
        return repository.findStreetViewUnconfirmed(query, Math.min(Math.max(limit, 1), 200), Math.max(offset, 0));
    }

    @GetMapping("/api/review/location-suspects")
    public List<LocationSuspect> locationSuspects(@RequestParam(name = "q", defaultValue = "") String query,
                                                  @RequestParam(name = "limit", defaultValue = "50") int limit,
                                                  @RequestParam(name = "offset", defaultValue = "0") int offset) {
        return repository.findLocationSuspects(query, Math.min(Math.max(limit, 1), 200), Math.max(offset, 0), false);
    }

    @GetMapping("/api/review/source-spread")
    public List<LocationSuspect> sourceSpread(@RequestParam(name = "q", defaultValue = "") String query,
                                              @RequestParam(name = "limit", defaultValue = "50") int limit,
                                              @RequestParam(name = "offset", defaultValue = "0") int offset) {
        return repository.findLocationSuspects(query, Math.min(Math.max(limit, 1), 200), Math.max(offset, 0), true);
    }

    @GetMapping("/api/review/multimode-quays")
    public List<MultimodeQuay> multimodeQuays() {
        return repository.findMultimodeQuays();
    }

    @GetMapping("/api/review/group-candidates")
    public List<GroupCandidate> groupCandidates() {
        return repository.findGroupCandidates();
    }

    @GetMapping("/api/review/brussels-names")
    public BrusselsNames brusselsNames() {
        return repository.findBrusselsNames();
    }

    @GetMapping("/api/review/mode-mismatches")
    public List<ModeMismatch> modeMismatches() {
        return repository.findModeMismatches();
    }

    @GetMapping("/api/review/duplicate-quays")
    public List<DuplicateQuay> duplicateQuays() {
        return repository.findDuplicateQuays();
    }

    @GetMapping("/api/review/rail-uic-worklist")
    public List<RailUicWorklistItem> railUicWorklist() {
        return repository.findRailUicWorklist();
    }

    @GetMapping("/api/review/uic-conflicts")
    public List<UicConflict> uicConflicts() {
        return repository.findUicConflicts();
    }

    @GetMapping("/api/review/identifier-schemes")
    public List<IdentifierScheme> identifierSchemes() {
        return repository.findIdentifierSchemes();
    }

    @GetMapping("/api/review/identifier-worklist")
    public List<IdentifierWorklistItem> identifierWorklist() {
        return repository.findIdentifierWorklist();
    }

    @GetMapping("/api/review/identifier-conflicts")
    public List<IdentifierConflict> identifierConflicts() {
        return repository.findIdentifierConflicts();
    }

    @GetMapping("/api/review/stop-aliases")
    public List<StopAliasItem> stopAliases() {
        return repository.findStopAliasWorklist();
    }

    @GetMapping("/api/review/export-hidden")
    public List<ExportHiddenItem> exportHidden() {
        return repository.findExportHiddenWorklist();
    }

    @GetMapping("/api/review/nl-chb")
    public List<NlChbLink> nlChbLinks() {
        return repository.findAllNlChbLinks();
    }

    @GetMapping("/api/review/epiap-conflicts")
    public List<Epiap.Conflict> epiapConflicts() {
        return repository.findEpiapConflicts();
    }

    @GetMapping("/api/review/epiap-curation-checks")
    public List<Epiap.CurationCheck> epiapCurationChecks() {
        return repository.findEpiapCurationChecks();
    }

    @GetMapping("/api/review/places/{code}")
    public ResponseEntity<Locality.Place> place(@PathVariable String code) {
        return localities.findPlace(code).map(ResponseEntity::ok).orElse(ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    @GetMapping("/api/review/places-missing-name")
    public List<Locality.MissingName> placesMissingName() {
        return localities.findMissingNames();
    }

    @GetMapping("/api/review/locality-issues")
    public List<Locality.Issue> localityIssues(@RequestParam(name = "kind") String kind,
                                               @RequestParam(name = "q", defaultValue = "") String query,
                                               @RequestParam(name = "limit", defaultValue = "50") int limit,
                                               @RequestParam(name = "offset", defaultValue = "0") int offset) {
        if (!LocalityRepository.ISSUE_KINDS.contains(kind)) {
            throw new InvalidRequestException("Onbekende werklijst: " + kind);
        }
        return localities.findIssues(kind, query, Math.min(Math.max(limit, 1), 200), Math.max(offset, 0));
    }

    @GetMapping("/api/review/locality-prefixes")
    public List<Locality.PrefixCandidate> localityPrefixes() {
        return localities.findPrefixCandidates();
    }

    /** POST omdat een voorvoegsel honderden quays kan hebben; leest alleen. */
    @PostMapping("/api/review/locality-prefix-places")
    public Locality.PrefixPlaces localityPrefixPlaces(@RequestBody Locality.PrefixPlacesRequest request) {
        if (request.quayIds() == null || request.quayIds().isEmpty()) {
            throw new InvalidRequestException("quayIds is verplicht.");
        }
        return localities.findPrefixPlaces(request.quayIds());
    }

    @GetMapping("/api/review/locality-prefix-decisions")
    public List<Locality.PrefixDecision> localityPrefixDecisions() {
        return localities.findPrefixDecisions();
    }

    @GetMapping("/api/review/locality-names")
    public Locality.NameOverview localityNames() {
        return localities.findNameOverview();
    }

    @GetMapping("/api/review/locality-names/stop/{id}")
    public Locality.NameTodo localityNameTodo(@PathVariable long id) {
        return localities.findNameTodo(id);
    }

    @GetMapping("/api/review/locality-names/{municipality}")
    public List<Locality.NameStop> localityNameStops(@PathVariable String municipality) {
        return localities.findNameStops(municipality);
    }

    @GetMapping("/api/review/feeds")
    public List<String> feeds() {
        return repository.findFeeds();
    }

    // no-cache + ETag: de browser bewaart de set en vraagt telkens of hij nog klopt (304 zonder body).
    // Expliciet gezet, anders zet Spring Security no-store en is er niets om te hervalideren.
    private static ResponseEntity<byte[]> mapResponse(StopMapCache.Snapshot snapshot) {
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).cacheControl(CacheControl.noCache())
            .eTag(snapshot.etag()).body(snapshot.json());
    }
}
