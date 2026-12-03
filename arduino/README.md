# Arduino-firmware

`SPMC_stepper_control_v2.2/` is de sketch voor de Arduino Uno die de detector over de rail beweegt, de laser schakelt en de SPCM triggert.

## Wat is nieuw in v2.2

- **Positie van de detector.** Na het commando `p` stuurt de Arduino regels `P<positie>;<toestand>;<laser>`, tot 10 per seconde tijdens bewegen en bij elke verandering. De web-app tekent daarmee een pijltje boven de grafiek.
- **Gekalibreerd midden in EEPROM.** Het midden van de scan (`offSet`, in stappen vanaf de eindschakelaar) staat niet meer vast in de code, maar in het EEPROM. De web-app bepaalt het uit een meting en slaat het op met `O<stappen>`.
- Alle commando's en antwoorden van v2.1 zijn hetzelfde gebleven. Het LabVIEW-programma werkt dus ook met v2.2.

## Flashen

Met de Arduino IDE: open `SPMC_stepper_control_v2.2/SPMC_stepper_control_v2.2.ino`, kies board *Arduino Uno* en de juiste poort, en klik op *Upload*. `AccelStepper.h/.cpp` staan in dezelfde map.

Of met `arduino-cli`:

```sh
arduino-cli compile --fqbn arduino:avr:uno arduino/SPMC_stepper_control_v2.2
arduino-cli upload  --fqbn arduino:avr:uno -p /dev/cu.usbmodem… arduino/SPMC_stepper_control_v2.2
```

Of vanuit de web-app: tabblad **Techniek → Upload firmware**. De app gebruikt `docs/firmware/SPMC_stepper_control_v2.2.hex`. Bouw dat bestand opnieuw na een wijziging in de sketch:

```sh
arduino-cli compile --fqbn arduino:avr:uno --output-dir /tmp/fw arduino/SPMC_stepper_control_v2.2
cp /tmp/fw/SPMC_stepper_control_v2.2.ino.hex docs/firmware/SPMC_stepper_control_v2.2.hex
```

Pas bij een nieuwe versie ook `docs/firmware/firmware.json` aan (versie, bestandsnaam, datum). Gebruik het `.hex`-bestand *zonder* bootloader.

**Na de eerste keer flashen** gebruikt de sketch het standaardmidden 5000 (kast *blauw*), want het EEPROM is nog leeg. In v2.1 stond per kast een eigen waarde in de code: wit 4860, groen 5025, blauw 5000, geel 5200. Stel het midden daarna in via de web-app: kalibreren met een meting, of de oude waarde invullen onder *Midden handmatig instellen*.

## Commando's (9600 baud)

| Commando | Werking | Antwoord |
|---|---|---|
| `l` `m` `r` | naar links / midden / rechts; laser aan | — |
| `h` | homen op de eindschakelaar, daarna naar links | — |
| `g` | scan van 300 bins, daarna terug naar links | — |
| `s` | stop (tijdens een scan: afbreken en terug naar links) | — |
| `H` `L` | laser aan / uit (alleen in rust) | — |
| `x` | wie ben je? | `X` |
| `W<ms>\r` | wachttijd per bin | `<ms>\r\n` |
| `i` *(v2.2)* | informatie | `I<versie>;<midden>;<maxLinks>;<maxRechts>;<bins>;<gehoomd>\r\n` |
| `p` *(v2.2)* | positiemeldingen aan (tot de poort sluit) | `P<positie>;<toestand>;<laser>\r\n` |
| `o` *(v2.2)* | midden opvragen | `O<midden>\r\n` |
| `O<n>\r` *(v2.2)* | midden instellen en in EEPROM bewaren (alleen in rust, 1000–9000) | `O<midden>\r\n` |

Toestand: 0 rust, 1 bewegen, 2 homen, 3 scannen. Positie in stappen (1 stap = 10 µm), 0 = eindschakelaar. `x`, `i`, `p` en `o` worden ook tijdens bewegen, homen en scannen beantwoord. Andere commando's worden tijdens homen genegeerd, net als in v2.1.

EEPROM: adres 0 een controlewoord (`0xD5C2`), adres 2 het midden als `long`.

De oude map `niet gebruiken SPMC_stepper_control_v2.1/` is de vorige versie, ter vergelijking.
