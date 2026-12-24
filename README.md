# chb

https://stops.gtfs.be

## Haltes bewerken (curatoren)

Alles begint in het detailpaneel: klik een halte op de kaart of zoek ze op. Zoeken kan ook op elk id dat afnemers uit
de export kennen: `BE:SPR:Quay:00008374` (of de PrivateCode `BE:Q:00008374`), een feed-id (`delijn:301234` of kaal)
en externe ids als `uic:8814001`; een samengevoegd object leidt naar wat ervan overblijft. Het paneel toont die ids
bovenaan, met een kopieerknop. De regels zelf (welk type,
wanneer groeperen, namen) staan in *Business Rules CHB* in de ndov-repo; de ?-knopjes in de viewer vatten
ze samen.

### 1. Eén halte: het formulier "Bewerken"

Bijna elke wijziging gebeurt hier. Eén keer opslaan wijzigt alles samen (`chb.update_stop`).

| veld | StopPlace | quay |
|---|---|---|
| Type | ja | alleen in een wrapper; onder een echte StopPlace wijzig je het type op die StopPlace |
| Publieke code | nee | ja |
| Ouder-id / "kies ouder" | onder een general hangen of eraf halen | naar een andere StopPlace verplaatsen; leeg = loskoppelen in een nieuwe wrapper |

Het type van een quay is altijd dat van zijn StopPlace. Een gekozen type geeft quays zonder modus
meteen de bijbehorende modus (`busStation` → `bus`, `tramStation` → `tram`, `ferryStop` → `ferry`). Een
quay met een andere modus blijft zoals hij is; past het type daar niet bij, dan weigert de database het
(UC006): verplaats dan de quay.

### 2. Namen per taal

In het blok "Namen" staat per taal (nl, fr, de, en en elke taal die de bron levert) een veld: typ de naam
en sla op (attribuut `name_<taal>`). Leeg opslaan haalt de curatornaam weg; dan geldt weer de naam uit de
bron, die grijs in het veld staat. De standaard (taalgebied) volgt vanzelf. Een aparte interne naam
is er niet meer om te bewerken.

Bij een quay staat bovenaan het paneel het plaatsblok: kies de plaats, typ per taal de kale naam ("Vanhaerenstraat") en
sla die op. Dat zet in één keer de plaats, de kale naam en `name_<taal>`; het blok "Namen" is dan niet meer nodig.

### Street View

De knop "Street View" bij een quay opent het beeld groot (sleutelloze embed, geen Google-kosten). Om te richten: open
het beeld in Google Maps, loop naar de juiste plek, draai en zoom naar de halte en plak de link in het veld eronder
(attribuut `streetview` = `lat,lon,heading,pitch,fov`; fov = zoom als kijkhoek in graden, oude waarden zonder fov tonen 90).
Is de halte op het actuele beeld niet te zien (werken)? Kies in Google Maps met de Tijdmachine een ouder beeld en plak
die link: dan komen ook het pano-id en de opnamemaand mee (`…,fov,pano,jjjj-mm`) en toont de viewer dat beeld. Is het standaardbeeld al goed, klik dan
"Klopt zo": ook dat telt als bevestigd. Geen bruikbaar beeld (afgesloten weg, nieuwe of tijdelijke
halte)? Klik "Street View onmogelijk" (`streetview` = `none`); ook dat telt als afgehandeld. De werklijst "Street View te bevestigen" onder Review toont elke quay
waarvoor dat nog moet.

De werklijst "Locatie verdacht" toont quays waarvan de door een curator bevestigde Street View de locatie verdacht
maakt: de camera staat meer dan 30 m van de quay, of het beeld kijkt van de quay weg. "Bronnen uiteen" toont quays
zonder bevestigde Street View waarvan de bronlocaties meer dan 25 m uiteenliggen: een vraag, geen conclusie. Het paneel van zo'n
quay toont de camera als gestippelde stip op de kaart; dat is een suggestie, verplaatsen doe je zelf met "Locatie
verplaatsen".

### Lijnen

Het paneel van een quay toont welke lijnen hem bedienen, met bestemming, aantal ritten en de periode waarin ze rijden
(`chb.quay_lines`, ndov V232). Bovenaan staat de periode van de quay als geheel; "korte periode" (minder dan 14 dagen)
of "loopt binnenkort af" (binnen 28 dagen) wijst op een tijdelijke halte. Een schuingedrukte bestemming komt niet uit
de bron maar is de naam van de laatste halte; "eindpunt" betekent dat de ritten hier eindigen. Geen lijnen = geen dienst
in de huidige dienstregelingsdata.

### Verbergen uit export

Operator-interne quays (De Lijn-dummies, nog niet bediende "(Netplan)"-haltes, in- en uitritten van stelplaatsen)
kun je uit het gepubliceerde stopregister halen: "Verbergen uit export…" in het paneel, met een verplichte reden
(attribuut `export_hidden`, ndov V231). Op een StopPlace verberg je zo al zijn quays. Een quay verdwijnt alleen
zolang geen rit hem bedient: een bediende quay blijft altijd in de export, en het paneel zegt dan "markering
inactief". De werklijst "Verbergen uit export" onder Rapporten toont de gemarkeerde quays en de kandidaten op naam,
met het aantal ritten (ndov V233).

### Aliassen

Noemen twee vervoerders dezelfde halte anders (De Lijn "Marmotlaan", MIVB "Marmot"), dan komt de andere naam als
`alias_<taal>` op de StopPlace, één per taal; NeTEx exporteert hem als `AlternativeName` (ndov#251, V266). De werklijst
"Aliassen" onder Rapporten toont de kandidaten: zet als alias, of "Geen alias" (`not_alias_<taal>`, één naam per regel,
ndov V267).

In het paneel van een StopPlace staat onder "Namen" het blok "Aliassen": per taal toevoegen, wijzigen of verwijderen,
zonder plaatsnaam. Een quay heeft geen eigen alias; daar staat een knop naar de StopPlace.

### Attributen

Losse sleutels en waarden onder het formulier, voor vrije sleutels. Type, code en ouder horen in het
formulier, namen per taal in het blok "Namen".

### 3. Meerdere haltes: de werkbalk

- **Groeperen**: losse quays of wrappers worden één nieuwe StopPlace met het gekozen type (ook de
  ontbrekende modi van de quays); echte StopPlaces komen onder een nieuwe general.
- **Samenvoegen**: dubbele objecten (dezelfde fysieke paal uit twee bronnen) worden er één. Iets anders
  dan verplaatsen.
- **Nieuwe StopPlace** en **wrapper promoveren**: een structuur van nul opbouwen.

De werklijsten onder Review openen telkens de halte in het detailpaneel; daar werk je verder met het
formulier.

**Vuistregel:** eigenschappen van één halte → "Bewerken". Haltes samen in of uit een structuur →
Groeperen of Samenvoegen. Namen per taal in het blok "Namen", attributen alleen voor vrije sleutels.

### Wat de import doet met je wijzigingen

Een gekozen type en een aangevulde modus blijven staan tot de import echt iets anders ziet (bv. nieuwe
ritten met een andere modus). Dan wint de import, en de geschiedenis van de halte toont het met de
notitie `overrides curatie`.

Verplaatst de import (of een ander systeem, geen curator) een quay meer dan 10 m, dan vervalt zijn bevestigde
Street View (`streetview`). Kijk het beeld dan opnieuw na.
