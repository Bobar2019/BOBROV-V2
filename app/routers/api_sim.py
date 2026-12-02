"""Routes du simulateur 3D : personnalisation des touches.

Le mapping est stocké hors de ``config.json`` (``sim_controls.json``), pour
qu'un ``git pull`` ou un ``sync.sh`` ne puisse jamais écraser le réglage de
l'installation. Lecture : défauts si rien n'a encore été enregistré.
Écriture : fusion, validation puis fichier temporaire + ``os.replace``.
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

from app.sim_controls import DEFAULT_KEYS, ControlsError, get_sim_controls

router = APIRouter(prefix="/api/sim", tags=["simulateur"])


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
