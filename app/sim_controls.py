"""Personnalisation des touches du simulateur 3D — persistée sur le disque du Pi.

Le fichier ``sim_controls.json`` (racine du projet) est créé au premier
enregistrement. Contrairement à ``config.json``, il ne contient qu'un seul
objet — le mapping des commandes du simulateur — pour que le réglage reste
propre à chaque installation : le fichier est ignoré par git (``.gitignore``)
et jamais transporté par ``sync.sh``.

Format écrit ::

    {"version": 1, "keys": {"forward": "KeyW", ...}}

Les codes sont ceux de ``KeyboardEvent.code`` (position physique de la touche,
identique en AZERTY et en QWERTY) et non ``KeyboardEvent.key`` (la lettre
imprimée, qui change de disposition). ``null`` = commande non assignée.

Le catalogue ci-dessous doit rester aligné sur
``static/sim_tidewater/src/core/KeyBindings.js`` (mêmes identifiants, mêmes
valeurs par défaut).
"""
from __future__ import annotations

import copy
import json
import logging
import os
import re
import threading
from pathlib import Path

from app.config import PROJECT_ROOT

log = logging.getLogger("bobrov.sim_controls")

CONTROLS_PATH = PROJECT_ROOT / "sim_controls.json"
CONTROLS_VERSION = 1

# Identifiants des commandes → code par défaut (None : non assignée).
#
# Les huit commandes de direction du ROV sont distinctes : avancer / reculer
# (surge), monter / descendre (heave), tourner à gauche / à droite (lacet) et
# latéral gauche / droite (translation, « crabe »). Une touche ne pilote jamais
# deux fonctions ; les flèches portent le latéral pour ne pas heurter E
# (embarquer / quitter).
DEFAULT_KEYS: dict[str, str | None] = {
    # déplacements (marche, nage, caméra libre, ROV)
    "forward": "KeyW",
    "back": "KeyS",
    "rise": "Space",
    "dive": "KeyC",
    "turn_left": "KeyA",
    "turn_right": "KeyD",
    "strafe_left": "ArrowLeft",
    "strafe_right": "ArrowRight",
    "sprint": "ShiftLeft",
    # ROV
    "interact": "KeyE",
    "free_cam": "KeyF",
    "lights": "KeyL",
    "internal_view": None,
    "chase_cam": None,
    # la centrale inertielle (BNO085, flux WebSocket /api/sim/imu)
    "imu": "KeyI",
    # ambiance / interface
    "pause_time": "KeyT",
    "mute": "KeyM",
    "settings": "KeyH",
    "help": "F1",
    "key_menu": "F2",
    "photo": "KeyP",
}

# Codes acceptés : KeyA, Digit1, Numpad4, Space, Escape, F1…F12, ArrowUp,
# ShiftLeft, IntlBackslash… soit une lettre suivie de lettres/chiffres.
_CODE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]{0,23}$")


class ControlsError(Exception):
    """Mapping invalide : identifiant inconnu, code malformé ou doublon."""


def _validate(keys: dict) -> None:
    """Vérifie le mapping complet (identifiants connus, codes, unicité)."""
    if not isinstance(keys, dict):
        raise ControlsError("keys : objet {id: code} attendu")
    unknown = sorted(set(keys) - set(DEFAULT_KEYS))
    if unknown:
        raise ControlsError("commande inconnue : " + ", ".join(unknown))
    seen: dict[str, str] = {}
    for action_id, code in keys.items():
        if code is None:
            continue
        if not isinstance(code, str) or not _CODE_RE.match(code):
            raise ControlsError(
                f"{action_id} : code de touche invalide "
                "(KeyboardEvent.code attendu, ex. KeyW, Space, F1)")
        if code in seen:
            raise ControlsError(
                f"{action_id} : la touche {code} est déjà utilisée par {seen[code]}")
        seen[code] = action_id


class SimControls:
    """Lecture/écriture thread-safe du mapping des touches (fichier dédié)."""

    def __init__(self, path: Path = CONTROLS_PATH):
        self._path = Path(path)
        self._lock = threading.RLock()
        self._data: dict | None = None

    # -- API publique --------------------------------------------------------

    def load(self) -> dict:
        """Lit le fichier ; absente ou illisible, les défauts prennent la main.

        Aucune écriture ici : un fichier corrompu est seulement signalé, la
        prochaine sauvegarde le remplacera proprement.
        """
        with self._lock:
            keys = copy.deepcopy(DEFAULT_KEYS)
            if self._path.exists():
                try:
                    raw = json.loads(self._path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError) as exc:
                    log.warning("sim_controls.json illisible (%s) : valeurs par défaut", exc)
                    raw = {}
                stored = raw.get("keys") if isinstance(raw, dict) else None
                if isinstance(stored, dict):
                    # fichier plus ancien (moins de commandes, ou identifiants
                    # retirés comme left/right scindés en turn_/strafe_) :
                    # les identifiants absents gardent leur défaut, les
                    # inconnus sont ignorés sans invalider le reste
                    for action_id, code in stored.items():
                        if action_id in keys:
                            keys[action_id] = code
                    try:
                        _validate(keys)
                    except ControlsError as exc:
                        log.warning("sim_controls.json incohérent (%s) : valeurs par défaut", exc)
                        keys = copy.deepcopy(DEFAULT_KEYS)
            self._data = {"version": CONTROLS_VERSION, "keys": keys}
            return copy.deepcopy(self._data)

    def get(self) -> dict:
        """Copie profonde du mapping courant."""
        with self._lock:
            return copy.deepcopy(self._ensure_loaded())

    def update(self, keys: dict) -> dict:
        """Fusionne un mapping partiel, valide, écrit de façon atomique."""
        with self._lock:
            current = self._ensure_loaded()
            merged = copy.deepcopy(current["keys"])
            if not isinstance(keys, dict) or not keys:
                raise ControlsError("keys : objet JSON non vide attendu")
            merged.update(keys)
            _validate(merged)
            data = {"version": CONTROLS_VERSION, "keys": merged}
            self._write(data)
            self._data = data
            log.info("sim_controls.json mis à jour (%d commandes)", len(merged))
            return copy.deepcopy(data)

    def reset(self) -> dict:
        """Revient au catalogue par défaut et persiste."""
        return self.update(copy.deepcopy(DEFAULT_KEYS))

    # -- Interne -------------------------------------------------------------

    def _ensure_loaded(self) -> dict:
        if self._data is None:
            self.load()
        assert self._data is not None
        return self._data

    def _write(self, data: dict) -> None:
        """Écriture atomique : fichier temporaire puis ``os.replace``."""
        tmp = self._path.with_name(self._path.name + ".tmp")
        try:
            tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n",
                           encoding="utf-8")
            os.replace(tmp, self._path)
        except OSError as exc:
            raise ControlsError(f"écriture de {self._path} impossible : {exc}") from exc


# Instance unique de l'application (remplacée dans les tests).
SIM_CONTROLS = SimControls()


def get_sim_controls() -> SimControls:
    """Accès au gestionnaire de touches global."""
    return SIM_CONTROLS
