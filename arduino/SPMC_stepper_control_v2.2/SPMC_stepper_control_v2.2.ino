/*
  Stepper and laser control for the single-photon double-slit experiment (University of Twente).

  version history:
  v1.0: final version, used for roll-out.
  v1.1: who-are-you response added.
  v1.2: debug off (Rindert Nauta). Who-are-you (x-->X) in the home routine. s (stop) in scan mode.
  v2.1: WAIT_TIME (W<ms>), for use with the v2.0 box.
  v2.2: position reporting and a calibrated centre (offSet) stored in EEPROM.
        All v2.1 commands and replies are unchanged, so the LabVIEW program still works.
        New output is sent only in reply to the new commands below.

  Positions are in motor steps, 1 step = 10 um. 0 is the limit switch.

  --0------------+-------------+----------------+----------------------
  --LimitPos------leftPos-------midPos-----------rightPos--------------
  ...............<---maxLeft--><--maxRight------>
  ...<------offSet------------->

  Serial commands, 9600 baud:
    l m r   go to left / middle / right position
    h       home on the limit switch, then go to the left position
    g       scan: numberOfBins bins from left to right, one SPCM trigger pulse pair per bin,
            then back to the left position
    s       stop (during a scan: stop the scan, go back to the left position)
    H L     laser on / off (only when idle)
    x       who are you            -> X
    W<n>\r  wait time per bin [ms] -> <n>\r\n
  New in v2.2:
    i       info                   -> I<version>;<offSet>;<maxLeft>;<maxRight>;<numberOfBins>;<homed 0/1>\r\n
    p       start position reports -> P<position>;<state>;<laser 0/1>\r\n, at most 10 per second while moving
            and on every state change. state: 0 idle, 1 moving, 2 homing, 3 scanning.
            Reports stay on until the port is closed (closing resets the Uno).
    o       read the centre        -> O<offSet>\r\n
    O<n>\r  set the centre to n steps and store it in EEPROM (only when idle,
            1000..9000)            -> O<offSet>\r\n (the old value if refused)
  x, i, p and o are also answered while homing, moving or scanning.
  Test build (2.2-gatetest), for checking whether the SPCM counts without its USB connection:
    T       hold the SCANNING/GATE line HIGH for 10 s (only when idle; the laser stays as it is)
                                   -> T1\r\n at the start, T0\r\n at the end. s ends it early.
*/
#include <EEPROM.h>
#include "AccelStepper.h"

#define FW_VERSION "2.2-gatetest"

// interface:
#define DIR_PIN 6
#define STEP_PIN 3

AccelStepper stepper(1, STEP_PIN, DIR_PIN);

int laserPin = 10;
int scanningPin = 12;
int LimitPosPlus = 4;
int LimitPosMin = 5;

long maxLeft = 750;   // steps
long maxRight = 750;  // steps

// Centre of the scan, in steps from the limit switch. Used until a calibrated
// value is stored in EEPROM. Values used per box in earlier versions:
// wit 4860, groen 5025, blauw 5000, geel 5200.
const long DEFAULT_OFFSET = 5000;
const long MIN_OFFSET = 1000;
const long MAX_OFFSET = 9000;
long offSet = DEFAULT_OFFSET;

// EEPROM layout: magic word at 0, offSet (long) at 2.
const int EE_MAGIC_ADDR = 0;
const int EE_OFFSET_ADDR = 2;
const uint16_t EE_MAGIC = 0xD5C2;

float homeSpeed = 700;
float ijlSpeed = 700;   // fast moving
float scanSpeed = 300;

long numberOfBins = 300;  // to be aligned with the SPCM software

int runMode = 4;  // start with homing
bool LaserPower = LOW;
int WAIT_TIME = 100;
bool homed = false;
bool laserIsOn = false;

void laserOut(bool on) {
  digitalWrite(laserPin, on ? HIGH : LOW);
  laserIsOn = on;
}

// position reports
enum { ST_IDLE = 0, ST_MOVING = 1, ST_HOMING = 2, ST_SCANNING = 3 };
bool reportOn = false;
int motionState = ST_HOMING;
int reportedState = -1;
bool reportedLaser = false;
long reportedPos = 0;
unsigned long lastReport = 0;

void loadOffset() {
  uint16_t magic;
  long value;
  EEPROM.get(EE_MAGIC_ADDR, magic);
  EEPROM.get(EE_OFFSET_ADDR, value);
  if (magic == EE_MAGIC && value >= MIN_OFFSET && value <= MAX_OFFSET) offSet = value;
  else offSet = DEFAULT_OFFSET;
}

void saveOffset(long value) {
  EEPROM.put(EE_OFFSET_ADDR, value);
  EEPROM.put(EE_MAGIC_ADDR, EE_MAGIC);
}

void report(bool force) {
  if (!reportOn) return;
  long pos = stepper.currentPosition();
  unsigned long now = millis();
  if (force || motionState != reportedState || laserIsOn != reportedLaser || (pos != reportedPos && now - lastReport >= 100)) {
    Serial.print('P');
    Serial.print(pos);
    Serial.print(';');
    Serial.print(motionState);
    Serial.print(';');
    Serial.println(laserIsOn ? 1 : 0);
    reportedState = motionState;
    reportedLaser = laserIsOn;
    reportedPos = pos;
    lastReport = now;
  }
}

void setState(int s) {
  motionState = s;
  report(false);
}

bool isQuery(int c) {
  return c == 'x' || c == 'i' || c == 'p' || c == 'o';
}

// Answers the commands that are safe at any moment. Returns true if c was one of them.
bool handleQuery(char c) {
  switch (c) {
    case 'x':
      Serial.print('X');
      return true;
    case 'i':
      Serial.print('I');
      Serial.print(FW_VERSION);
      Serial.print(';');
      Serial.print(offSet);
      Serial.print(';');
      Serial.print(maxLeft);
      Serial.print(';');
      Serial.print(maxRight);
      Serial.print(';');
      Serial.print(numberOfBins);
      Serial.print(';');
      Serial.println(homed ? 1 : 0);
      return true;
    case 'p':
      reportOn = true;
      report(true);
      return true;
    case 'o':
      Serial.print('O');
      Serial.println(offSet);
      return true;
  }
  return false;
}

// While moving: answer queries, leave every other command waiting for the main loop.
void serveQueries() {
  while (Serial.available() > 0 && isQuery(Serial.peek())) handleQuery(Serial.read());
}

void setup() {
  Serial.begin(9600);
  while (!Serial) {
    ;  // wait for serial port to connect. Needed for Leonardo only
  }
  stepper.setMaxSpeed(1000);
  stepper.setAcceleration(1000);

  pinMode(DIR_PIN, OUTPUT);
  pinMode(STEP_PIN, OUTPUT);
  pinMode(LimitPosPlus, INPUT);
  pinMode(LimitPosMin, INPUT);
  pinMode(laserPin, OUTPUT);
  pinMode(scanningPin, OUTPUT);

  LaserPower = false;
  laserOut(LOW);
  digitalWrite(scanningPin, LOW);

  loadOffset();
  // Position is unknown until homing; assume the detector was left near the centre.
  stepper.setCurrentPosition(offSet);
}

void loop() {
  long midPos = offSet;
  long leftPos = midPos - maxLeft;
  long rightPos = midPos + maxRight;
  long stepSize = (rightPos - leftPos) / numberOfBins;  // must be a whole number

  if (Serial.available() > 0) {
    char c = Serial.read();
    if (handleQuery(c)) {
      // answered
    } else if (c == 'l') {
      runMode = 1;
    } else if (c == 'm') {
      runMode = 2;
    } else if (c == 'r') {
      runMode = 3;
    } else if (c == 'h') {
      runMode = 4;
    } else if (c == 'g') {
      runMode = 5;
    } else if (c == 's') {
      runMode = 0;
    } else if ((c == 'H') && (runMode == 0)) {
      LaserPower = HIGH;
    } else if ((c == 'L') && (runMode == 0)) {
      LaserPower = LOW;
    } else if (c == 'W') {
      WAIT_TIME = Serial.parseInt();
      Serial.println(WAIT_TIME);
      if (WAIT_TIME == 0) {
        WAIT_TIME = 100;
      }
    } else if (c == 'O') {
      long value = Serial.parseInt();
      if (runMode == 0 && value >= MIN_OFFSET && value <= MAX_OFFSET) {
        if (value != offSet) saveOffset(value);
        offSet = value;
      }
      Serial.print('O');
      Serial.println(offSet);
      return;  // positions are recomputed from the new offSet next time round
    } else if (c == 'T' && runMode == 0) {
      gateTest(10000);
    }
  }

  // ----------- go to left / mid / right ------------
  // As in v2.1: the laser is on while moving there and stays on until the next command.
  if (runMode == 1 || runMode == 2 || runMode == 3) {
    long target = runMode == 1 ? leftPos : (runMode == 2 ? midPos : rightPos);
    if (stepper.currentPosition() != target) gotoPos(HIGH, target, ST_MOVING);
    laserOut(HIGH);
    setState(ST_IDLE);
  }

  // -------- homing -------------------
  if (runMode == 4) {
    setState(ST_HOMING);
    laserOut(LOW);
    digitalWrite(scanningPin, LOW);
    stepper.setSpeed(-homeSpeed);
    while (digitalRead(LimitPosMin) == LOW) {
      stepper.runSpeed();
      delay(2);
      report(false);
      if (Serial.available() > 0) {
        handleQuery(Serial.read());  // other commands are ignored while homing
      }
    }
    stepper.setCurrentPosition(0);  // limit switch reached
    homed = true;
    report(true);
    runMode = -1;  // go to the left position and wait
  }

  // ----------- scan ------------
  if (runMode == 5) {
    gotoPos(LOW, leftPos, ST_MOVING);
    setState(ST_SCANNING);
    stepper.setSpeed(scanSpeed);
    laserOut(HIGH);
    for (long next = leftPos; next < rightPos; next = next + stepSize) {
      stepper.moveTo(next);
      stepper.setSpeed(scanSpeed);
      while (stepper.currentPosition() != next) {
        stepper.runSpeedToPosition();
        report(false);
      }
      report(true);  // position of this bin
      delay(10);
      digitalWrite(scanningPin, HIGH);  // start counter
      digitalWrite(scanningPin, LOW);
      delay(WAIT_TIME);
      digitalWrite(scanningPin, HIGH);  // stop counter
      digitalWrite(scanningPin, LOW);

      bool stop = false;
      while (Serial.available() > 0) {
        char c = Serial.read();
        if (handleQuery(c)) continue;
        if (c == 's') {
          stop = true;
          break;
        }
        // other commands are ignored during a scan
      }
      if (stop) break;
    }
    laserOut(LOW);
    runMode = -1;
  }

  // ----------- return to the left position and wait ------------
  if (runMode == -1) {
    gotoPos(LOW, leftPos, ST_MOVING);
    runMode = 0;
  }

  // ----------- wait ------------
  if (runMode == 0) {
    setState(ST_IDLE);
    laserOut(LaserPower);
    digitalWrite(scanningPin, LOW);
  }
}

// Test: gate HIGH for ms milliseconds. In External Gating mode the SPCM counts
// (and the speaker clicks) only while the gate is HIGH.
void gateTest(unsigned long ms) {
  Serial.println("T1");
  digitalWrite(scanningPin, HIGH);
  unsigned long start = millis();
  while (millis() - start < ms) {
    if (Serial.available() > 0) {
      char c = Serial.read();
      if (c == 's') break;
      handleQuery(c);
    }
  }
  digitalWrite(scanningPin, LOW);
  Serial.println("T0");
}

void gotoPos(int laserOn, long pos, int state) {
  setState(state);
  laserOut(laserOn);
  digitalWrite(scanningPin, LOW);
  stepper.moveTo(pos);
  stepper.setSpeed(ijlSpeed);
  while (stepper.currentPosition() != pos) {
    stepper.runSpeedToPosition();
    report(false);
    serveQueries();
  }
  report(true);
}
