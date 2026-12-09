# Chatkluis

**Chatten zonder cloud.** Je gesprekken staan alleen op je eigen apparaten. Berichten worden op jouw apparaat versleuteld en gaan via een *doorgeefluik* dat je zelf beheert, bijvoorbeeld je Synology. Het doorgeefluik bewaart een bericht alleen tot het is opgehaald en kan het niet lezen.

Zusje van [Notitiekluis](https://github.com/iburgerogt013/noteapp), met hetzelfde ontwerp en dezelfde server.

<p>
<img src="docs/screenshots/telefoon-gesprek.png" alt="Gesprek op een Android-telefoon met twee vinkjes: ontvangen" width="250">
<img src="docs/screenshots/telefoon-controleplaatjes.png" alt="Controleplaatjes om een contact te verifiëren" width="250">
</p>
<img src="docs/screenshots/laptop-groep.png" alt="Groepsgesprek op een laptop" width="760">

## Wat kan het?

| | |
|---|---|
| 💬 **1-op-1 en groepen** | Chat met één persoon of met een groep. Groepsleden hoeven elkaar niet als contact te hebben. |
| 🔗 **Uitnodigen met een link** | Stuur een link via WhatsApp, sms of mail. Wie hem opent, staat direct in je contacten. De link werkt voor één persoon en is 14 dagen geldig. |
| 🐶🍎 **Controleplaatjes** | Vergelijk 6 plaatjes met je contact (bijvoorbeeld als jullie elkaar zien of bellen). Zijn ze gelijk, dan leest niemand mee. |
| 📱💻 **Al je apparaten** | Koppel je telefoon, laptop en tablet met een QR-code. Al je gesprekken staan op allemaal, ook wat je op een ander apparaat stuurt of leest. |
| 📮 **Ook als de ander offline is** | Het doorgeefluik bewaart het versleutelde bericht tot de ontvanger de app opent. ✓ betekent dat het bericht klaarstaat, ✓✓ dat het is ontvangen. |
| 📵 **Apparaat kwijt?** | Verwijder het bij *Apparaten*: het krijgt geen nieuwe berichten meer. |
| ♿ **Toegankelijk** | Volledig te bedienen met toetsenbord en schermlezer (berichten in een live-regio), met hoog contrast, donker thema, tekst tot 200%, extra leesbare letters en grotere knoppen. |

## Hoe het werkt

```
 Ilse (telefoon + laptop)          doorgeefluik (Synology)           Bram (telefoon)
 ────────────────────────          ───────────────────────           ───────────────
 "Hoi!" ── versleuteld voor Bram ──▶ brievenbus van Bram ───────────▶ ophalen, wissen
        └─ versleuteld voor Ilse ──▶ brievenbus van Ilse' laptop ───▶ (zo blijft je laptop bij)
                                                              ◀───── ✓✓ ontvangstbevestiging
```

- **Account.** Elke persoon heeft een account met twee sleutels: ECDSA P-256 om te ondertekenen en ECDH P-256 om te versleutelen. Die staan op al zijn of haar apparaten. Bij het koppelen gaan ze versleuteld mee, na het vergelijken van 4 controleplaatjes.
- **Brievenbus.** Elk apparaat heeft een eigen brievenbus. Het adres is de SHA-256 van een geheim token: iedereen met het adres kan iets bezorgen, maar alleen het apparaat zelf kan lezen en opruimen.
- **Bericht.** Een bericht wordt ondertekend door de afzender en per ontvanger versleuteld: een eenmalige ECDH-sleutel, dan HKDF, dan AES-256-GCM. Het gaat naar **alle** apparaten van alle deelnemers, ook naar je eigen andere apparaten.
- **Ontvangen.** De ontvanger controleert de handtekening. Berichten van onbekenden worden genegeerd.
- **Opslag op het apparaat:** IndexedDB. **Op het doorgeefluik:** alleen versleutelde enveloppen. Die worden gewist bij ophalen, of na 30 dagen als ze niet zijn opgehaald.

## Het doorgeefluik (je Synology)

Chatkluis gebruikt **dezelfde server als Notitiekluis**, uitgebreid met brievenbussen. Notitiekluis blijft er gewoon op werken.

**Al een doorgeefluik voor Notitiekluis?** Werk het bij in drie stappen:
1. Vervang `server.js` in je map `docker/notitiekluis` door [`server/server.js`](server/server.js) uit deze repository.
2. Maak in diezelfde map een map `data`. Daarin bewaart het doorgeefluik berichten die nog niet zijn opgehaald, zodat ze een herstart overleven.
3. Open in **Container Manager** het project, kies **Action → Stop**, en vervang bij **YAML Configurations** de tekst door [`docker-compose.yml`](docker-compose.yml). Sla op en start opnieuw.

**Controle:** `https://jouw-adres:8443/v1/health` moet `"features":["rooms","boxes"]` laten zien.

**Nieuw?** Volg de stappen uit de README van Notitiekluis (Container Manager, DDNS met Let's Encrypt, reverse proxy op HTTPS), met [`docker-compose.yml`](docker-compose.yml) uit deze repository. Gebruik altijd **HTTPS**: browsers en de Android-app weigeren `http://`.

Lokaal proberen:

```bash
npm start          # app + doorgeefluik op http://localhost:8080
```

## Installeren

- **Web / iPhone / computer:** zet GitHub Pages aan (Settings → Pages → Source: *GitHub Actions*). De app staat daarna op `https://iburgerogt013.github.io/chatkluis/`. Installeer hem via het browsermenu. Uitnodigingslinks uit de Android-app verwijzen naar dit adres.
- **Android-app (APK):** de workflow *Android-app (APK)* bouwt hem automatisch. Stel eenmalig het geheim `ANDROID_SIGNING_PASSWORD` in (minstens 16 tekens), dan installeert elke nieuwe versie als update. Dit werkt net als bij Notitiekluis. Maak een release met een tag zoals `v1.0.0` en de APK wordt eraan gehangen.

## Testen

```bash
npm test        # tegen een echt doorgeefluik: uitnodigen, offline bezorgen, niets leesbaar op de server,
                # vreemden genegeerd, groepen, eigen apparaat koppelen en verwijderen
npm run e2e     # 3 gescheiden browsers (Ilse laptop + telefoon, Bram telefoon) via de echte interface
```

## Bekende beperkingen

- **Berichten komen binnen zolang de app open is.** Er zijn geen pushmeldingen: daarvoor zou een dienst van Google of Apple nodig zijn. Open de app en alles wat klaarstaat komt direct binnen.
- **Groepen zijn bedoeld voor kleine groepen.** Elk bericht wordt per lid apart versleuteld, wat prima werkt tot zo'n 20 personen.
- **Wat al op een verloren apparaat staat, kun je niet op afstand wissen.** Gebruik een schermvergrendeling.
