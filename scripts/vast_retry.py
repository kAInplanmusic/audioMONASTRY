"""Retry einer einzelnen Vast-Rolle (TODO.md Abschnitt 4, 2.2).

Bei einem Zeitlimit oder einem endgueltigen `/ready`-Fehler wird die Instanz zerstoert und die Rolle neu gemietet: hoechstens
`VAST_RETRY_MAX_ATTEMPTS` Versuche (Standard 3, erlaubt 1..3) mit exponentiellem Abstand. Die bestehenden Kosten- und
Zeitregeln bleiben vorrangig: der Kaltstart-Abbruch in `wait_ready()` und die Kostenwaechter der Miete greifen unveraendert,
eine abgelehnte Ersatzmiete beendet die Wiederholung sofort. Fehlermeldungen gehen nur maskiert in Logs (keine Schluessel,
Tokens, signierten URLs).
"""
import os
import re

MAX_ATTEMPTS_LIMIT = 3
SECRET_ENV_MARKERS = ('TOKEN', 'KEY', 'SECRET', 'PASSWORD', 'CREDENTIAL')


def max_attempts(environ=None):
    """Versuche je Rolle inklusive des ersten Mietvorgangs (1 = kein Retry)."""
    raw = str((environ if environ is not None else os.environ).get('VAST_RETRY_MAX_ATTEMPTS', '') or '').strip()
    if not raw:
        return MAX_ATTEMPTS_LIMIT
    value = int(raw)
    if not 1 <= value <= MAX_ATTEMPTS_LIMIT:
        raise RuntimeError('VAST_RETRY_MAX_ATTEMPTS must be between 1 and %d' % MAX_ATTEMPTS_LIMIT)
    return value


def attempt_timeout_seconds(environ=None):
    """Zeitlimit eines Versuchs bis `/ready` + `/models` (Standard 600 s, 0 = nur Fehler loesen einen Retry aus)."""
    raw = str((environ if environ is not None else os.environ).get('VAST_RETRY_ATTEMPT_SECONDS', '') or '').strip()
    value = float(raw) if raw else 600.0
    if value != 0 and not 120 <= value <= 1800:
        raise RuntimeError('VAST_RETRY_ATTEMPT_SECONDS must be 0 or between 120 and 1800')
    return value


def backoff_seconds(retry_number, base=15.0, cap=120.0):
    """Exponentieller Abstand vor dem n-ten Retry (1 -> 15 s, 2 -> 30 s, ...), gedeckelt."""
    return min(cap, base * (2 ** max(0, int(retry_number) - 1)))


def mask_secrets(text, environ=None):
    """Fehlertext fuer Logs: Werte geheimer Umgebungsvariablen, Bearer-Tokens, URLs und lange Kennungen maskieren."""
    text = str(text)
    for name, value in (environ if environ is not None else os.environ).items():
        if any(marker in name.upper() for marker in SECRET_ENV_MARKERS) and isinstance(value, str) and len(value) >= 8:
            text = text.replace(value, '[redacted]')
    text = re.sub(r'(?i)bearer\s+\S+', 'Bearer [redacted]', text)
    text = re.sub(r'https?://\S+', '[url]', text)
    text = re.sub(r'[A-Za-z0-9_./:@?&=%+\-]{24,}', '[identifier]', text)
    return text[:240]


class RoleRetry:
    """Buchfuehrung je Rolle: Versuchsnummer, Start des laufenden Versuchs, faelliger Ersatz nach dem Backoff."""

    def __init__(self, attempts=None, timeout=None):
        self.max_attempts = max_attempts() if attempts is None else attempts
        self.timeout = attempt_timeout_seconds() if timeout is None else timeout
        self.attempts = {}       # Rolle -> Nummer des laufenden Versuchs (1 = Erstmiete)
        self.started = {}        # Rolle -> Start des laufenden Versuchs
        self.due = {}            # Rolle -> Zeitpunkt der faelligen Ersatzmiete
        self.history = []        # Diagnose ohne Geheimnisse

    def begin(self, role, now):
        self.attempts.setdefault(role, 1)
        self.started.setdefault(role, now)

    def timed_out(self, role, now):
        return self.timeout > 0 and role not in self.due and now - self.started.get(role, now) >= self.timeout

    def can_retry(self, role):
        return self.attempts.get(role, 1) < self.max_attempts

    def schedule(self, role, now, reason):
        """Fehlschlag verbuchen; liefert den Backoff in Sekunden oder None, wenn keine Versuche mehr bleiben."""
        attempt = self.attempts.get(role, 1)
        self.history.append({'role': role, 'attempt': attempt, 'reason': mask_secrets(reason)})
        if not self.can_retry(role):
            return None
        pause = backoff_seconds(attempt)
        self.due[role] = now + pause
        return pause

    def pending(self, role):
        return role in self.due

    def ready_to_replace(self, role, now):
        return role in self.due and now >= self.due[role]

    def replaced(self, role, now):
        self.due.pop(role, None)
        self.attempts[role] = self.attempts.get(role, 1) + 1
        self.started[role] = now
