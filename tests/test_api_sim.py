"""Tests de la personnalisation des touches du simulateur 3D.

Le fichier de persistance vit dans ``tmp_path`` (jamais à la racine du dépôt) :
les tests couvrent les défauts sans fichier, l'aller-retour d'écriture, les
refus de validation et le repli sur les défauts si le fichier est corrompu.

Un dernier test compare le catalogue Python à celui du front
(``static/sim_tidewater/src/core/KeyBindings.js``) : les deux listes doivent
rester strictement identiques, sinon l'interface enverrait un identifiant que
le serveur refuse.
"""
from __future__ import annotations

import json
import re

import pytest
from fastapi.testclient import TestClient

from app import sim_controls
from app.config import PROJECT_ROOT
from app.main import app
from app.routers import api_sim
from app.sim_controls import DEFAULT_KEYS, SimControls

KEYS_JS = PROJECT_ROOT / "static" / "sim_tidewater" / "src" / "core" / "KeyBindings.js"


@pytest.fixture
def controls(tmp_path, monkeypatch):
    """Gestionnaire isolé : fichier dans tmp_path, instance globale remplacée."""
    manager = SimControls(tmp_path / "sim_controls.json")
    monkeypatch.setattr(sim_controls, "SIM_CONTROLS", manager)
    return manager


@pytest.fixture
def client(controls):
    return TestClient(app)


def test_defaults_when_nothing_saved(client, controls):
    """Sans fichier : les défauts, et aucune écriture déclenchée par la lecture."""
    data = client.get("/api/sim/controls").json()
    assert data["status"] == "ok"
    assert data["version"] == 1
    assert data["keys"] == DEFAULT_KEYS
    assert data["defaults"] == DEFAULT_KEYS
    assert not controls._path.exists()


def test_save_then_read_back(client, controls):
    """Enregistrement : fichier JSON sur disque, puis relecture identique."""
    response = client.post("/api/sim/controls", json={"keys": {"forward": "KeyZ"}})
    assert response.status_code == 200
    assert response.json()["keys"]["forward"] == "KeyZ"

    stored = json.loads(controls._path.read_text(encoding="utf-8"))
    assert stored == {"version": 1, "keys": {**DEFAULT_KEYS, "forward": "KeyZ"}}

    # un nouveau gestionnaire relit le fichier (le Pi relit au redémarrage)
    reloaded = SimControls(controls._path).get()
    assert reloaded["keys"]["forward"] == "KeyZ"
    assert reloaded["keys"]["back"] == DEFAULT_KEYS["back"]


def test_partial_patch_keeps_other_keys(client):
    """Un patch partiel ne touche pas les autres commandes."""
    client.post("/api/sim/controls", json={"keys": {"forward": "KeyZ"}})
    client.post("/api/sim/controls", json={"keys": {"dive": "KeyX"}})
    keys = client.get("/api/sim/controls").json()["keys"]
    assert keys["forward"] == "KeyZ"
    assert keys["dive"] == "KeyX"
    assert keys["rise"] == DEFAULT_KEYS["rise"]


def test_unassign_with_null(client):
    """``null`` retire l'assignation (commande sans touche)."""
    client.post("/api/sim/controls", json={"keys": {"lights": None}})
    assert client.get("/api/sim/controls").json()["keys"]["lights"] is None


def test_unknown_action_is_rejected(client, controls):
    """Identifiant inconnu : 422, aucun fichier écrit."""
    response = client.post("/api/sim/controls", json={"keys": {"jump": "KeyJ"}})
    assert response.status_code == 422
    assert "jump" in response.json()["detail"]
    assert not controls._path.exists()


def test_invalid_code_is_rejected(client, controls):
    """Code hors ``KeyboardEvent.code`` : 422 (chaîne vide, tiret, nombre)."""
    for code in ("", "Key-W", 42):
        response = client.post("/api/sim/controls", json={"keys": {"forward": code}})
        assert response.status_code == 422, code
    assert not controls._path.exists()


def test_duplicate_key_is_rejected(client, controls):
    """Deux commandes sur la même touche : 422 (le front résout avant l'envoi)."""
    response = client.post("/api/sim/controls", json={"keys": {"back": "KeyW"}})
    assert response.status_code == 422
    assert "déjà utilisée" in response.json()["detail"]
    assert not controls._path.exists()


def test_missing_keys_object_is_rejected(client):
    """Corps sans objet ``keys`` : 422."""
    assert client.post("/api/sim/controls", json={}).status_code == 422
    assert client.post("/api/sim/controls", json={"keys": []}).status_code == 422


def test_corrupt_file_falls_back_to_defaults(tmp_path, caplog):
    """Fichier illisible : défauts servis, fichier laissé en place (pas d'écrasement)."""
    path = tmp_path / "sim_controls.json"
    path.write_text("{pas du json", encoding="utf-8")
    manager = SimControls(path)
    assert manager.get()["keys"] == DEFAULT_KEYS
    assert path.read_text(encoding="utf-8") == "{pas du json"
    assert "illisible" in caplog.text


def test_inconsistent_file_falls_back_to_defaults(tmp_path):
    """Fichier valide mais incohérent (doublon) : défauts, sans lever d'exception."""
    path = tmp_path / "sim_controls.json"
    path.write_text(json.dumps({"version": 1, "keys": {"forward": "KeyS"}}), encoding="utf-8")
    assert SimControls(path).get()["keys"] == DEFAULT_KEYS


def test_write_is_atomic_and_leaves_no_temporary(client, controls):
    """Écriture atomique : fichier final présent, aucun ``.tmp`` résiduel."""
    client.post("/api/sim/controls", json={"keys": {"mute": "KeyN"}})
    assert controls._path.exists()
    assert not controls._path.with_name(controls._path.name + ".tmp").exists()


# Les huit directions du ROV : poussée, verticalité, lacet et translation sont
# quatre canaux distincts, chacun sur sa propre commande.
DIRECTIONS = ("forward", "back", "rise", "dive",
              "turn_left", "turn_right", "strafe_left", "strafe_right")


def test_eight_rov_directions_are_distinct():
    """Les huit directions existent et ne partagent aucune touche."""
    assert all(action in DEFAULT_KEYS for action in DIRECTIONS)
    codes = [DEFAULT_KEYS[action] for action in DIRECTIONS]
    assert len(set(codes)) == len(codes), "deux directions partagent une touche"
    # ni le lacet ni le latéral ne heurtent « embarquer / quitter »
    assert DEFAULT_KEYS["interact"] not in (
        DEFAULT_KEYS["turn_left"], DEFAULT_KEYS["turn_right"],
        DEFAULT_KEYS["strafe_left"], DEFAULT_KEYS["strafe_right"])


def test_legacy_file_gets_the_new_directions(tmp_path):
    """Fichier d'avant la scission left/right : les nouvelles clés prennent leur défaut."""
    path = tmp_path / "sim_controls.json"
    path.write_text(json.dumps({"version": 1, "keys": {
        "forward": "KeyZ", "left": "KeyJ", "right": "KeyK",
    }}), encoding="utf-8")
    keys = SimControls(path).get()["keys"]
    assert keys["forward"] == "KeyZ"  # le réglage du pilote est conservé
    for action in DIRECTIONS[1:]:
        assert keys[action] == DEFAULT_KEYS[action], action
    assert "left" not in keys and "right" not in keys  # identifiants retirés


def test_catalogue_matches_the_frontend():
    """Le catalogue Python et celui du simulateur (KeyBindings.js) sont identiques."""
    source = KEYS_JS.read_text(encoding="utf-8")
    catalogue = source.split("KEY_ACTIONS", 1)[1].split("];", 1)[0]
    ids = re.findall(r"id:\s*'([a-z_]+)'", catalogue)
    assert ids, "catalogue introuvable dans KeyBindings.js"
    assert set(ids) == set(DEFAULT_KEYS), "identifiants divergents entre Python et JS"
    # et leurs valeurs par défaut doivent coïncider aussi
    entries = re.finditer(r"id:\s*'([a-z_]+)',[^}]*?def:\s*(?:'([^']+)'|(null))", catalogue)
    checked = 0
    for entry in entries:
        checked += 1
        assert (entry.group(2) or None) == DEFAULT_KEYS[entry.group(1)], entry.group(1)
    assert checked == len(DEFAULT_KEYS), "toutes les commandes n'ont pas de « def » lisible"


# ── la centrale inertielle (BNO085, flux WebSocket /api/sim/imu) ────────────


class _StubLink:
    """Liaison série figée : la dernière trame que le flux doit republier."""

    def __init__(self, telemetry):
        self._telemetry = telemetry

    def get_telemetry(self):
        return self._telemetry


def test_inertial_unit_has_its_own_default():
    """« Centrale inertielle » : KeyI par défaut, et aucune autre commande sur cette touche."""
    assert DEFAULT_KEYS["imu"] == "KeyI"
    owners = [action for action, code in DEFAULT_KEYS.items() if code == "KeyI"]
    assert owners == ["imu"], "KeyI est déjà prise"


def test_legacy_file_gets_the_inertial_unit(tmp_path):
    """Fichier du Pi d'avant la centrale : la clé est complétée par son défaut, le reste intact."""
    path = tmp_path / "sim_controls.json"
    path.write_text(json.dumps({"version": 1, "keys": {
        "forward": "ArrowUp", "back": "ArrowDown", "internal_view": "Semicolon",
    }}), encoding="utf-8")
    keys = SimControls(path).get()["keys"]
    assert keys["imu"] == DEFAULT_KEYS["imu"]
    assert keys["internal_view"] == "Semicolon"  # le réglage du pilote est conservé


def test_imu_stream_republishes_the_frame(monkeypatch, controls):
    """La WS pousse la trame série : quaternion w/x/y/z, gyro en °/s, âge de la trame."""
    frame = {"quat": [0.5, 0.5, 0.5, 0.5], "gyro": [1.0, -2.5, 0.25], "age_s": 0.08}
    monkeypatch.setattr(api_sim, "get_serial_link", lambda: _StubLink(frame))
    with TestClient(app).websocket_connect("/api/sim/imu") as socket:
        sample = socket.receive_json()
    assert sample["quat"] == [0.5, 0.5, 0.5, 0.5]
    assert sample["gyro"] == [1.0, -2.5, 0.25]
    assert sample["age_s"] == 0.08
    assert isinstance(sample["t"], int) and sample["t"] > 0


def test_imu_stream_is_mute_without_telemetry(monkeypatch, controls):
    """Liaison muette : « quat » nul, jamais une orientation à zéro — le client lit « en attente »."""
    monkeypatch.setattr(api_sim, "get_serial_link", lambda: _StubLink(None))
    with TestClient(app).websocket_connect("/api/sim/imu") as socket:
        sample = socket.receive_json()
    assert sample["quat"] is None
    assert sample["gyro"] is None
