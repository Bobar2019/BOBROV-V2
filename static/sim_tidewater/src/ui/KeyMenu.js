// « Commandes du jeu » — personnalisation des touches du simulateur.
//
// Chaque ligne montre une commande et sa touche actuelle ; cliquer sur la
// touche arme la capture, la prochaine touche pressée la remplace (Échap
// annule). Une touche déjà attribuée est retirée de l'autre commande, avec un
// message : une touche ne pilote jamais deux fonctions.
//
// « Enregistrer » écrit le mapping sur le Pi (POST /api/sim/controls, fichier
// sim_controls.json) ; « Réinitialiser par défaut » rétablit le catalogue du
// code, sans écrire tant que l'on n'a pas enregistré.

import { KEYS, KEY_ACTIONS, KEY_GROUPS } from '../core/KeyBindings.js';
import { icon } from './icons.js';

const h = ( tag, cls, attrs ) => {

	const e = document.createElement( tag );
	if ( cls ) e.className = cls;
	if ( attrs ) for ( const k in attrs ) {

		const v = attrs[ k ];
		if ( v === undefined || v === null || v === false ) continue;
		if ( k === 'html' ) e.innerHTML = v;
		else if ( k === 'text' ) e.textContent = v;
		else e.setAttribute( k, v === true ? '' : String( v ) );

	}
	return e;

};

// Keys that belong to the dialog itself (focus traversal, button activation):
// they are forwarded to the focused element while the menu is open.
const DIALOG_KEYS = new Set( [ 'Tab', 'Enter', 'NumpadEnter', 'Space', 'ArrowUp', 'ArrowDown',
	'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown' ] );

export class KeyMenu {

	constructor( { container = document.body, onToast = null } = {} ) {

		this.container = container;
		this.onToast = onToast || ( () => {} );
		this.capturing = null; // action id waiting for a key
		this.dirty = false; // local changes not saved on the Pi yet
		this.open = false;

		this.el = this._build();
		this.container.append( this.el );

		// the labels follow every change, wherever it comes from
		KEYS.onChange( () => {

			if ( this.open ) this.render();

		} );

		this._onKey = ( e ) => this.onKey( e );

	}

	// ---------------------------------------------------------------- build

	_build() {

		const el = h( 'div', 'tw-help tw-interactive tw-keymenu', {
			role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tw-keymenu-title', hidden: true,
		} );
		el.innerHTML = `
			<div class="tw-help-card tw-glass">
				<header class="tw-help-head">
					<div>
						<h2 id="tw-keymenu-title">Commandes du jeu</h2>
						<p>Cliquez sur une touche puis appuyez sur la nouvelle. <kbd>Échap</kbd> annule la capture.</p>
					</div>
					<button type="button" class="tw-icon-btn tw-keymenu-close" aria-label="Fermer" data-tip="Fermer">${ icon( 'close' ) }</button>
				</header>
				<div class="tw-help-grid tw-keymenu-grid"></div>
				<footer class="tw-keymenu-foot">
					<span class="tw-keymenu-status" role="status" aria-live="polite"></span>
					<button type="button" class="tw-keymenu-btn tw-keymenu-reset">${ icon( 'reset' ) }<span>Réinitialiser par défaut</span></button>
					<button type="button" class="tw-keymenu-btn is-primary tw-keymenu-save">Enregistrer</button>
				</footer>
			</div>`;

		this.grid = el.querySelector( '.tw-keymenu-grid' );
		this.statusEl = el.querySelector( '.tw-keymenu-status' );
		this.saveBtn = el.querySelector( '.tw-keymenu-save' );
		this.resetBtn = el.querySelector( '.tw-keymenu-reset' );

		el.querySelector( '.tw-keymenu-close' ).addEventListener( 'click', () => this.close() );
		this.saveBtn.addEventListener( 'click', () => this._save() );
		this.resetBtn.addEventListener( 'click', () => this._reset() );
		el.addEventListener( 'click', ( e ) => {

			if ( e.target === el ) this.close();

		} );

		return el;

	}

	/** One row per command, grouped as the catalogue says. */
	render() {

		this.grid.textContent = '';
		const sections = new Map();
		for ( const action of KEY_ACTIONS ) {

			let section = sections.get( action.group );
			if ( ! section ) {

				section = h( 'section' );
				section.append( h( 'h3', null, { text: KEY_GROUPS[ action.group ] || action.group } ) );
				sections.set( action.group, section );
				this.grid.append( section );

			}

			const row = h( 'div', 'tw-help-row tw-keymenu-row' );
			const waiting = this.capturing === action.id;
			const btn = h( 'button', 'tw-key-btn', {
				type: 'button',
				'data-action': action.id,
				'aria-label': `${ action.label } — ${ KEYS.label( action.id ) }`,
				title: 'Cliquer, puis appuyer sur la nouvelle touche',
			} );
			btn.append( h( 'kbd', null, { text: waiting ? 'Appuyez…' : KEYS.label( action.id ) } ) );
			if ( waiting ) btn.classList.add( 'is-waiting' );
			if ( ! KEYS.keys[ action.id ] ) btn.classList.add( 'is-empty' );
			btn.addEventListener( 'click', () => this._capture( action.id ) );

			const text = h( 'span', 'tw-help-text' );
			text.append( document.createTextNode( action.label ) );
			// la précision du catalogue : lacet, translation, poussée…
			if ( action.detail ) text.append( h( 'small', null, { text: action.detail } ) );
			const alts = KEYS.alts( action.id );
			if ( alts.length ) {

				text.append( h( 'small', null, {
					text: 'aussi ' + alts.map( ( c ) => KEYS.keyLabel( c ) ).join( ' / ' ),
				} ) );

			}

			row.append( btn, text );
			section.append( row );

		}

	}

	// ---------------------------------------------------------------- state

	toggle() {

		if ( this.open ) this.close();
		else this.openMenu();

	}

	openMenu() {

		if ( this.open ) return;
		this.open = true;
		this.capturing = null;
		document.exitPointerLock?.();
		this.render();
		this.el.hidden = false;
		this.el.classList.add( 'is-on' );
		if ( ! this.statusEl.textContent ) this._status( KEYS.ready && ! KEYS.online
			? 'Pi injoignable : ces touches restent locales tant qu’elles ne sont pas enregistrées.'
			: '' );
		window.addEventListener( 'keydown', this._onKey, true );

	}

	close() {

		if ( ! this.open ) return;
		this.open = false;
		this.capturing = null;
		this.el.classList.remove( 'is-on' );
		this.el.hidden = true;
		window.removeEventListener( 'keydown', this._onKey, true );

	}

	_capture( actionId ) {

		this.capturing = actionId;
		this.render();
		const btn = this.grid.querySelector( `[data-action="${ actionId }"]` );
		if ( btn ) btn.focus();
		this._status( 'Appuyez sur la touche à attribuer — Échap pour annuler.' );

	}

	onKey( e ) {

		// capture first: the key belongs to the command being redefined
		if ( this.capturing ) {

			e.preventDefault();
			e.stopPropagation();
			if ( e.code === 'Escape' ) {

				this.capturing = null;
				this.render();
				this._status( 'Capture annulée.' );
				return;

			}
			if ( e.repeat ) return;
			const actionId = this.capturing;
			const freed = KEYS.assign( actionId, e.code );
			this.capturing = null;
			this.dirty = true;
			this.render();
			const lost = freed.map( ( id ) => KEY_ACTIONS.find( ( a ) => a.id === id )?.label ).filter( Boolean );
			this._status( lost.length
				? `${ KEYS.label( actionId ) } attribuée — retirée de : ${ lost.join( ', ' ) }.`
				: `${ KEYS.label( actionId ) } attribuée.` );
			if ( lost.length ) this.onToast( `${ KEYS.label( actionId ) } retirée de ${ lost.join( ', ' ) }` );
			return;

		}
		if ( e.code === 'Escape' || e.code === KEYS.keys.key_menu ) {

			e.preventDefault();
			e.stopPropagation();
			this.close();
			return;

		}
		// everything else is the scene's: keep it from moving while the menu is open
		if ( ! DIALOG_KEYS.has( e.code ) ) e.stopPropagation();

	}

	// ---------------------------------------------------------------- backend

	async _save() {

		this.saveBtn.disabled = true;
		this._status( 'Enregistrement sur le Raspberry Pi…' );
		try {

			await KEYS.save();
			this.dirty = false;
			this._status( 'Touches enregistrées sur le Raspberry Pi.' );
			this.onToast( 'Touches enregistrées' );

		} catch ( e ) {

			this._status( `Échec de l’enregistrement : ${ e.message }`, true );

		} finally {

			this.saveBtn.disabled = false;

		}

	}

	_reset() {

		KEYS.reset();
		this.capturing = null;
		this.dirty = true;
		this.render();
		this._status( 'Touches par défaut rétablies — « Enregistrer » les applique au Pi.' );

	}

	_status( text, error = false ) {

		this.statusEl.textContent = text;
		this.statusEl.classList.toggle( 'is-error', error );

	}

}
