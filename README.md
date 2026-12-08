# single photon double-slit-experiment
Dutch repository to use the Single photon double slit experiment of the University of Twente

Next to software a number of articles are included to provide didactial approaches.

## Web-app (vervangt het LabVIEW-programma)

In [`docs/`](docs/) staat een web-app die de Arduino (Web Serial) en de Thorlabs SPCM20A (WebUSB/USBTMC) direct vanuit de browser bestuurt. Er is geen installatie of LabVIEW-runtime nodig.

- Werkt volledig in **Chrome of Edge** op Windows, macOS, Linux en ChromeOS. Firefox heeft wel Web Serial (Arduino: bewegen, laser) maar geen WebUSB, dus de SPCM werkt daar niet. Safari ondersteunt geen van beide.
- Publiceren: *Settings → Pages → Deploy from a branch → `master`, map `/docs`*.
- Lokaal draaien: `python3 serve.py` en open <http://localhost:8000>. (Gebruik niet `python3 -m http.server`: dan bewaart de browser oude scriptbestanden.)
- Proberen zonder opstelling: voeg `?demo` toe aan de URL (gesimuleerde metingen).
- Windows: de browser kan de SPCM alleen openen als de WinUSB-driver eraan gekoppeld is (eenmalig, met [Zadig](https://zadig.akeo.ie/), vraagt beheerdersrechten). Lukt het openen niet, dan toont de app zelf de uitleg; ook te vinden onder *Techniek → SPCM op Windows*. Proberen: `?demo=nowinusb`.

Extra ten opzichte van LabVIEW: export naar CSV, een tabelweergave, en plots blijven bewaard na herladen.
Met Arduino-firmware 2.2 (zie [`arduino/`](arduino/)) toont de grafiek ook waar de detector staat, en kan het midden van het interferentiepatroon worden gekalibreerd en in de Arduino worden opgeslagen.
Demo met de oude firmware: `?demo=v21`.
