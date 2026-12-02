// Catalogue central des commandes clavier du simulateur, et mapping courant.
//
// Les touches sont identifiées par `KeyboardEvent.code` — la position physique
// de la touche — et non par `KeyboardEvent.key` (la lettre imprimée) : « KeyW »
// reste la même touche au même endroit en AZERTY et en QWERTY, alors que la
// lettre affichée, elle, change. L'affichage passe par `label()` : la légende
// réelle de la touche quand le navigateur sait la donner
// (navigator.keyboard.getLayoutMap), un nom lisible sinon.
//
// Le mapping est enregistré sur le Pi (POST /api/sim/controls) et relu au
// chargement (GET /api/sim/controls) : il survit donc aux rechargements, aux
// mises à jour du code et au redémarrage du service. Sans backend (copie
// autonome de la scène), les défauts du catalogue s'appliquent.
//
// Le catalogue doit rester aligné sur app/sim_controls.py (mêmes identifiants,
// mêmes valeurs par défaut) : tests/test_api_sim.py le vérifie.

const CONTROLS_URL = '/api/sim/controls';

// group : section du menu « Commandes du jeu » ; alts : codes fixes qui restent
// acceptés en plus de la touche assignée (paires Maj/Alt gauche-droite) ;
// detail : la précision affichée sous le libellé (menu et aide).
//
// Les huit directions du ROV sont des commandes distinctes : avancer / reculer
// (surge), monter / descendre (heave), tourner à gauche / à droite (lacet) et
// latéral gauche / droite (translation, « crabe »). Aucune touche ne porte deux
// fonctions ; le latéral va sur les flèches pour ne pas heurter E (embarquer).
export const KEY_ACTIONS = [
	// ---- conduite (à pied, à la nage, caméra libre, aux commandes du ROV)
	{ id: 'forward', label: 'Avancer', detail: 'poussée avant', group: 'move', def: 'KeyW' },
	{ id: 'back', label: 'Reculer', detail: 'poussée arrière', group: 'move', def: 'KeyS' },
	{ id: 'rise', label: 'Monter', detail: 'remontée verticale — sauter, nager, faire surface', group: 'move', def: 'Space' },
	{ id: 'dive', label: 'Descendre', detail: 'plongée verticale — s’accroupir', group: 'move', def: 'KeyC', alts: [ 'ControlLeft', 'ControlRight' ] },
	{ id: 'turn_left', label: 'Tourner à gauche', detail: 'lacet bâbord, sans glissement latéral', group: 'move', def: 'KeyA' },
	{ id: 'turn_right', label: 'Tourner à droite', detail: 'lacet tribord, sans glissement latéral', group: 'move', def: 'KeyD' },
	{ id: 'strafe_left', label: 'Latéral gauche', detail: 'translation bâbord (crabe)', group: 'move', def: 'ArrowLeft' },
	{ id: 'strafe_right', label: 'Latéral droite', detail: 'translation tribord (crabe)', group: 'move', def: 'ArrowRight' },
	{ id: 'sprint', label: 'Courir / plein gaz', group: 'move', def: 'ShiftLeft', alts: [ 'ShiftRight' ] },
	// ---- ROV et caméras
	{ id: 'interact', label: 'Embarquer / quitter le ROV', group: 'rov', def: 'KeyE' },
	{ id: 'free_cam', label: 'Caméra libre autour du ROV', group: 'rov', def: 'KeyF' },
	{ id: 'internal_view', label: 'Vue interne (caméra de bord)', group: 'rov', def: null },
	{ id: 'chase_cam', label: 'Caméra de suivi (accrocher / relâcher)', group: 'rov', def: null },
	{ id: 'imu', label: 'Centrale inertielle', detail: 'le ROV en main pilote le ROV 3D, le marcheur et le vol libre (WebSocket)', group: 'rov', def: 'KeyI' },
	{ id: 'lights', label: 'Projecteurs / lampe torche', group: 'rov', def: 'KeyL' },
	// ---- ambiance et interface
	{ id: 'pause_time', label: 'Pause / reprise du temps', group: 'ui', def: 'KeyT' },
	{ id: 'mute', label: 'Couper / remettre le son', group: 'ui', def: 'KeyM' },
	{ id: 'settings', label: 'Panneau de réglages', group: 'ui', def: 'KeyH' },
	{ id: 'help', label: 'Aide — liste des commandes', group: 'ui', def: 'F1' },
	{ id: 'key_menu', label: 'Commandes du jeu — personnaliser', group: 'ui', def: 'F2' },
	{ id: 'photo', label: 'Mode photo (interface masquée)', group: 'ui', def: 'KeyP' },
];

export const KEY_GROUPS = {
	move: 'Déplacements',
	rov: 'ROV et caméras',
	ui: 'Ambiance et interface',
};

// Noms lisibles des touches qui n'impriment pas de caractère (ou pas le même
// selon la disposition) : repli quand la carte de clavier n'est pas disponible.
const KEY_NAMES = {
	Space: 'Espace', Escape: 'Échap', Tab: 'Tab', Enter: 'Entrée', NumpadEnter: 'Entrée num.',
	Backspace: 'Retour', Delete: 'Suppr', Insert: 'Inser', Home: 'Origine', End: 'Fin',
	PageUp: 'Page préc.', PageDown: 'Page suiv.', CapsLock: 'Verr. maj', ContextMenu: 'Menu',
	PrintScreen: 'Impr. écran', ScrollLock: 'Arrêt défil', Pause: 'Pause',
	ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
	ShiftLeft: 'Maj G', ShiftRight: 'Maj D',
	ControlLeft: 'Ctrl G', ControlRight: 'Ctrl D',
	AltLeft: 'Alt G', AltRight: 'Alt D',
	MetaLeft: 'Cmd G', MetaRight: 'Cmd D',
	Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
	Backslash: '\\', Semicolon: ';', Quote: '\'', Comma: ',', Period: '.',
	Slash: '/', IntlBackslash: '<', IntlRo: '¥', IntlYen: '¥',
	NumpadAdd: 'Num +', NumpadSubtract: 'Num -', NumpadMultiply: 'Num *',
	NumpadDivide: 'Num /', NumpadDecimal: 'Num .', NumpadComma: 'Num ,',
	NumpadEqual: 'Num =',
};

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test( navigator.platform || '' );

/** Le nom lisible d'un code, sans prétendre à la légende du clavier. */
function fallbackLabel( code ) {

	if ( ! code ) return '—';
	if ( KEY_NAMES[ code ] ) {

		// « Cmd G » n'a de sens que sur un Mac : ailleurs, c'est la touche Windows
		const name = KEY_NAMES[ code ];
		return isMac ? name : name.replace( 'Cmd', 'Win' );

	}
	if ( code.startsWith( 'Key' ) && code.length === 4 ) return code.slice( 3 );
	if ( code.startsWith( 'Digit' ) ) return code.slice( 5 );
	if ( code.startsWith( 'Numpad' ) ) return 'Num ' + code.slice( 6 );
	return code;

}

export class KeyBindings {

	constructor() {

		this.keys = {};
		for ( const action of KEY_ACTIONS ) this.keys[ action.id ] = action.def;
		this.ready = false; // the backend has answered (or failed) once
		this.online = false; // the last exchange succeeded
		this._layout = null; // KeyboardLayoutMap, when the browser gives one
		this._listeners = [];
		this._loadLayout();

	}

	/** The real legend printed on the keys, when the browser exposes the layout. */
	async _loadLayout() {

		if ( typeof navigator === 'undefined' || ! navigator.keyboard?.getLayoutMap ) return;
		try {

			this._layout = await navigator.keyboard.getLayoutMap();
			this._emit();

		} catch {

			// permission refused or API disabled: the fallback names are good enough

		}

	}

	// ---------------------------------------------------------------- display

	/** Readable name of a code: the key's own legend first, a name otherwise. */
	keyLabel( code ) {

		if ( ! code ) return '—';
		if ( this._layout ) {

			const legend = this._layout.get( code );
			if ( legend ) return legend.length === 1 ? legend.toUpperCase() : legend;

		}
		return fallbackLabel( code );

	}

	/** Readable name of the key currently assigned to an action. */
	label( actionId ) {

		return this.keyLabel( this.keys[ actionId ] );

	}

	/** The fixed extra codes of an action (Shift right, Control right…). */
	alts( actionId ) {

		const action = KEY_ACTIONS.find( ( a ) => a.id === actionId );
		return ( action && action.alts ) || [];

	}

	// ---------------------------------------------------------------- reads

	/** Every code that triggers an action: the assigned one, then its fixed pair. */
	codes( actionId ) {

		const code = this.keys[ actionId ];
		return code ? [ code, ...this.alts( actionId ) ] : [ ...this.alts( actionId ) ];

	}

	is( actionId, code ) {

		return this.codes( actionId ).includes( code );

	}

	/** Key held this frame, as Input.down() reads it. */
	down( input, actionId ) {

		return this.codes( actionId ).some( ( code ) => input.down( code ) );

	}

	/** Key pressed this frame (one edge per press), as Input.hit() reads it. */
	hit( input, actionId ) {

		return this.codes( actionId ).some( ( code ) => input.hit( code ) );

	}

	// ---------------------------------------------------------------- writes

	/**
	 * Assigns a code to an action. A key that already drives another command is
	 * taken from it (one key, one command) — the caller reports it to the user.
	 * Returns the ids that lost the key.
	 */
	assign( actionId, code ) {

		const freed = [];
		if ( ! code ) return freed;
		for ( const other of KEY_ACTIONS ) {

			if ( other.id === actionId ) continue;
			if ( this.keys[ other.id ] === code ) {

				this.keys[ other.id ] = null;
				freed.push( other.id );

			}

		}
		this.keys[ actionId ] = code;
		this._emit();
		return freed;

	}

	/** Back to the catalogue, without asking the Pi (the menu saves explicitly). */
	reset() {

		for ( const action of KEY_ACTIONS ) this.keys[ action.id ] = action.def;
		this._emit();

	}

	/** The full mapping, as the endpoint takes it. */
	payload() {

		return { ...this.keys };

	}

	// ---------------------------------------------------------------- backend

	/** Reads the saved mapping; the defaults stay in place until it answers. */
	async load() {

		try {

			const res = await fetch( CONTROLS_URL, { cache: 'no-store' } );
			if ( ! res.ok ) throw new Error( String( res.status ) );
			const data = await res.json();
			const keys = data && data.keys;
			if ( keys && typeof keys === 'object' ) {

				for ( const action of KEY_ACTIONS ) {

					if ( Object.prototype.hasOwnProperty.call( keys, action.id ) ) {

						this.keys[ action.id ] = keys[ action.id ] || null;

					}

				}

			}
			this.ready = this.online = true;
			this._emit();

		} catch {

			// no backend behind the page: the catalogue's defaults drive the frame
			this.ready = true;
			this.online = false;
			this._emit();

		}

	}

	/** Writes the mapping on the Pi; throws with the server's own message. */
	async save() {

		let res;
		try {

			res = await fetch( CONTROLS_URL, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify( { keys: this.payload() } ),
			} );

		} catch ( e ) {

			this.online = false;
			throw new Error( 'Raspberry Pi injoignable' );

		}
		if ( ! res.ok ) {

			this.online = false;
			let detail = `erreur ${ res.status }`;
			try {

				const body = await res.json();
				if ( body && body.detail ) detail = String( body.detail );

			} catch {

				// a proxy error page, not the API's JSON

			}
			throw new Error( detail );

		}
		const data = await res.json();
		if ( data && data.keys && typeof data.keys === 'object' ) this.keys = { ...data.keys };
		this.ready = this.online = true;
		this._emit();
		return data;

	}

	// ---------------------------------------------------------------- on-screen

	/** Notifies the UI (labels, menus) after any change. */
	onChange( fn ) {

		this._listeners.push( fn );
		return () => {

			const i = this._listeners.indexOf( fn );
			if ( i >= 0 ) this._listeners.splice( i, 1 );

		};

	}

	/**
	 * Rewrites every annotation on the page: any element carrying
	 * `data-key="<action id>"` shows that command's key, and any element with
	 * `data-key-tip` gets `data-tip-base (KEY)` as its tooltip.
	 */
	refresh( root = document ) {

		for ( const el of root.querySelectorAll( '[data-key]' ) ) {

			const label = this.label( el.dataset.key );
			if ( el.textContent !== label ) el.textContent = label;

		}
		for ( const el of root.querySelectorAll( '[data-key-tip]' ) ) {

			const base = el.dataset.tipBase || '';
			el.dataset.tip = base ? `${ base } (${ this.label( el.dataset.keyTip ) })` : this.label( el.dataset.keyTip );

		}

	}

	_emit() {

		this.refresh();
		for ( const fn of this._listeners.slice() ) {

			try {

				fn( this );

			} catch ( e ) {

				console.error( 'key bindings listener failed', e );

			}

		}

	}

}

// One instance for the whole scene: App, Player, FlyCamera and the UI read it.
export const KEYS = new KeyBindings();
