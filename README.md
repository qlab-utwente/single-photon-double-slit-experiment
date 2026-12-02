# single photon double-slit-experiment
Dutch repository to use the Single photon double slit experiment of the University of Twente

Next to software a number of articles are included to provide didactial approaches.

## Web-app (vervangt het LabVIEW-programma)

In [`docs/`](docs/) staat een web-app die de Arduino (Web Serial) en de Thorlabs SPCM20A (WebUSB/USBTMC) direct vanuit de browser bestuurt. Er is geen installatie of LabVIEW-runtime nodig.

- Werkt in **Chrome of Edge** op Windows, macOS, Linux en ChromeOS. Safari en Firefox ondersteunen WebUSB/Web Serial niet.
- Publiceren: *Settings → Pages → Deploy from a branch → `master`, map `/docs`*.
- Lokaal draaien: `python3 -m http.server -d docs 8000` en open <http://localhost:8000>.
- Proberen zonder opstelling: voeg `?demo` toe aan de URL (gesimuleerde metingen).
- Windows: als de SPCM al een NI-VISA/Thorlabs-driver heeft, kan de browser het apparaat niet openen. Wijs dan met [Zadig](https://zadig.akeo.ie/) de WinUSB-driver toe aan de SPCM.

Extra ten opzichte van LabVIEW: export naar CSV, een tabelweergave, en plots blijven bewaard na herladen.
