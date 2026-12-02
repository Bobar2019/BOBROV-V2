"""Routes du simulateur 3D : personnalisation des touches et flux inertiel.

Le mapping est stocké hors de ``config.json`` (``sim_controls.json``), pour
qu'un ``git pull`` ou un ``sync.sh`` ne puisse jamais écraser le réglage de
l'installation. Lecture : défauts si rien n'a encore été enregistré.
Écriture : fusion, validation puis fichier temporaire + ``os.replace``.

``WS /api/sim/imu`` pousse la dernière attitude du BNO085 telle que la
télémétrie série la décode (``quat`` = w, x, y, z) : le simulateur n'ouvre ce
flux qu'en mode « Centrale inertielle » (static/sim_tidewater/src/net/
ImuBridge.js) et le referme en sortant du mode.
"""
from __future__ import annotations

import asyncio
import logging
import time

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect

from app.serial_link import get_serial_link
from app.sim_controls import DEFAULT_KEYS, ControlsError, get_sim_controls

log = logging.getLogger("bobrov.sim")

router = APIRouter(prefix="/api/sim", tags=["simulateur"])

# 30 publications par seconde : la liaison série est plus lente, la dernière
# attitude connue est republiée entre deux trames — le client n'attend jamais.
IMU_HZ = 30


def imu_sample() -> dict:
    """Dernière attitude du BNO085, prête à être poussée au simulateur.

    ``t`` : horodatage serveur (ms) · ``age_s`` : âge de la trame série ·
    ``quat`` : (w, x, y, z) unitaires · ``gyro`` : (°/s). ``quat`` vaut
    ``None`` quand aucune télémétrie n'est arrivée (IMU absent, liaison
    muette) : le client y lit « en attente », jamais une orientation nulle.
    """
    telemetry = get_serial_link().get_telemetry() or {}
    sample = {
        "t": int(time.time() * 1000),
        "age_s": telemetry.get("age_s"),
        "quat": None,
        "gyro": None,
    }
    quat = telemetry.get("quat")
    if isinstance(quat, (list, tuple)) and len(quat) == 4:
        sample["quat"] = [round(float(value), 6) for value in quat]
        gyro = telemetry.get("gyro")
        if isinstance(gyro, (list, tuple)) and len(gyro) == 3:
            sample["gyro"] = [round(float(value), 2) for value in gyro]
    return sample


@router.get("/controls", summary="Mapping des touches du simulateur")
async def read_controls() -> dict:
    """Mapping sauvegardé, complété par les défauts et par le catalogue."""
    data = get_sim_controls().get()
    return {
        "status": "ok",
        "version": data["version"],
        "keys": data["keys"],
        "defaults": dict(DEFAULT_KEYS),
    }


@router.post("/controls", summary="Enregistrement du mapping des touches")
async def update_controls(patch: dict) -> dict:
    """Valide puis persiste le mapping (partiel accepté, fusionné).

    Corps attendu : ``{"keys": {"forward": "KeyZ", ...}}``. ``null`` retire
    l'assignation d'une commande. Un identifiant inconnu, un code malformé ou
    une touche attribuée deux fois est refusé (422) sans écriture disque.
    """
    keys = patch.get("keys") if isinstance(patch, dict) else None
    if not isinstance(keys, dict):
        raise HTTPException(status_code=422, detail="keys : objet {id: code} attendu")
    try:
        data = get_sim_controls().update(keys)
    except ControlsError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"status": "ok", "version": data["version"], "keys": data["keys"]}


@router.websocket("/imu")
async def imu_stream(websocket: WebSocket) -> None:
    """Flux de la centrale inertielle : une trame JSON toutes les ~33 ms.

    La connexion est ouverte par le simulateur au passage en mode « Centrale
    inertielle » et refermée en sortant du mode ; elle ne coûte donc rien le
    reste du temps. Une trame sans ``quat`` signifie « liaison muette ».
    """
    await websocket.accept()
    log.info("Centrale inertielle : flux WebSocket ouvert")
    try:
        while True:
            await websocket.send_json(imu_sample())
            await asyncio.sleep(1.0 / IMU_HZ)
    except WebSocketDisconnect:
        pass
    except Exception:  # client parti (onglet fermé) : la boucle meurt avec le socket
        log.debug("Centrale inertielle : flux interrompu", exc_info=True)
    finally:
        log.info("Centrale inertielle : flux WebSocket fermé")
