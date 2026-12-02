// The bench's inertial unit, live, as a game pad. The BNO085 rides in the telemetry frame the
// cockpit already decodes (app/protocol.py: quat = w, x, y, z); /api/sim/imu republishes it over a
// WebSocket, and this bridge turns it into two sticks while « Centrale inertielle » is on. Nothing
// is connected the rest of the time: the socket is opened on the switch and closed on it.
//
// The two axes are the pad's, not the frame's: the list of the vehicle in the hand steers (roll
// to starboard turns to starboard), its trim dives and surfaces (nose up climbs) — the same two
// channels the rudder keys and « Monter / Plonger » write. The heading itself is never used: no
// tare, no absolute pose, so the model keeps its own compass and nothing spins on the switch. The
// walker (Player) and the free flight (FlyCamera) read the same two sticks; the mouse keeps the
// sight, and the keys keep the surge, the sway and the gaze.
//
// A dead band around level keeps a hand at rest from steering, and the full deflection is reached
// well before the vehicle is on its side (STICK_FULL), so the pad stays usable in the hand.
//
// A frame older than FRESH_MS releases everything: sticks() turns null, the keys have the channels
// back, and an unplugged probe, a silent serial link or a dropped socket never freezes the model.
// The socket itself is retried on its own.

import { decode } from './RealTelemetry.js';

const PATH = '/api/sim/imu';
const FRESH_MS = 500; // a frame older than this and the keys have the sticks back
const RETRY_MS = 1500; // reconnection cadence while the mode is on and the socket is down
const SMOOTH_HZ = 12; // slerp toward the newest sample (~80 ms: the network's jitter, not the motion)
const STICK_DEAD = 0.06; // rad (~3.4°): a hand at rest steers nothing
const STICK_FULL = 0.45; // rad (~26°) laid down = full deflection

const clamp = ( v, a, b ) => ( v < a ? a : v > b ? b : v );
const wrapPi = ( a ) => Math.atan2( Math.sin( a ), Math.cos( a ) );
const norm = ( q ) => {

	const n = Math.hypot( q[ 0 ], q[ 1 ], q[ 2 ], q[ 3 ] );
	return n > 0 ? [ q[ 0 ] / n, q[ 1 ] / n, q[ 2 ] / n, q[ 3 ] / n ] : [ 1, 0, 0, 0 ];

};

/** One stick axis: dead band at rest, full deflection before the vehicle is on its side. */
function stickAxis( rad ) {

	const a = Math.abs( rad );
	if ( a <= STICK_DEAD ) return 0;
	return Math.sign( rad ) * Math.min( 1, ( a - STICK_DEAD ) / ( STICK_FULL - STICK_DEAD ) );

}

/** The endpoint on the page's own origin: `wss` behind the HTTPS listener WebGPU needs. */
function endpoint() {

	if ( typeof location === 'undefined' ) return PATH;
	return `${ location.protocol === 'https:' ? 'wss' : 'ws' }://${ location.host }${ PATH }`;

}

export class ImuBridge {

	/**
	 * @param {object} options
	 * @param {object} options.invert  the scene's axis sense, kept for the settings; the sticks
	 *                                 read the hand's own gesture and are never re-inverted
	 */
	constructor( { invert = null } = {} ) {

		this.active = false; // the switch: off, nothing is connected and nothing is driven
		this.state = 'off'; // 'off' | 'waiting' (socket up, no usable frame) | 'live'
		this.invert = invert; // live reference: the settings' switches stay readable

		this._ws = null;
		this._gen = 0; // a late event from a closed socket is ignored
		this._retryAt = 0;
		this._at = 0; // performance.now() of the last usable frame
		this._heard = false; // a sample has been held since the switch-on

		this._q = null; // smoothed sensor quaternion [w, x, y, z]
		this._target = null; // the newest sample
		this._euler = null; // quaternion-less payload: { roll, pitch, yaw } (rad)
		this._eulerAt = null; // the smoothed one, while the payload carries angles

		this._stick = { turn: 0, lift: 0 }; // -1..1, the pad's two channels (see sticks())

	}

	// ── switch ──────────────────────────────────────────────────────────────

	/** Flips the mode; returns the state it now holds. */
	toggle() {

		this.setActive( ! this.active );
		return this.active;

	}

	setActive( on ) {

		on = !! on;
		if ( on === this.active ) return this.active;
		this.active = on;
		this._forget();
		if ( on ) this._connect();
		else this._close();
		return this.active;

	}

	/** Drops every sample held: the sticks go back to rest on the next frame. */
	_forget() {

		this._heard = false;
		this._at = 0;
		this._q = this._target = this._euler = this._eulerAt = null;
		this._stick.turn = 0;
		this._stick.lift = 0;
		this.state = this.active ? 'waiting' : 'off';

	}

	// ── one frame ───────────────────────────────────────────────────────────

	update( dt ) {

		if ( ! this.active ) {

			this.state = 'off';
			return;

		}

		const now = performance.now();
		if ( ! this._ws && now >= this._retryAt ) this._connect();

		// the socket being open proves nothing: only a decoded sample ages out on its own, so a
		// unit that stops talking leaves the frame to the keys within half a second
		const fresh = this._heard && now - this._at <= FRESH_MS;
		this.state = fresh ? 'live' : 'waiting';
		if ( ! fresh ) return;

		const k = 1 - Math.exp( - dt * SMOOTH_HZ );
		if ( this._target ) slerp( this._q, this._target, k );
		else if ( this._euler ) this._eulerAt = lerpEuler( this._eulerAt, this._euler, k );

		const raw = this._target ? decode( this._q ) : this._eulerAt;
		if ( ! raw ) return;

		// the hand's own gesture, not the scene's axis sense: rolling the vehicle to starboard turns
		// to starboard (the controller's steer is positive to port), lifting the nose climbs (its
		// vertical is positive towards the surface). The heading is not a stick: it is left alone.
		this._stick.turn = - stickAxis( raw.roll );
		this._stick.lift = stickAxis( raw.pitch );

	}

	/**
	 * The pad's two channels, -1..1, or null while no fresh frame holds them:
	 * `turn` positive to port (the frame's steer), `lift` positive towards the surface (its heave).
	 */
	sticks() {

		return this.active && this.state === 'live' ? this._stick : null;

	}

	/** « Active » when the BNO085 frames arrive, « En attente » when the flow is mute. */
	stateLabel() {

		return this.state === 'live' ? 'Active' : this.active ? 'En attente' : 'Inactive';

	}

	// ── the socket ──────────────────────────────────────────────────────────

	_connect() {

		if ( ! this.active || this._ws || typeof WebSocket === 'undefined' ) return;
		const gen = this._gen;
		let ws;
		try {

			ws = new WebSocket( endpoint() );

		} catch {

			this._retryAt = performance.now() + RETRY_MS;
			return;

		}

		this._ws = ws;
		ws.onmessage = ( e ) => {

			if ( gen !== this._gen ) return;
			let data;
			try {

				data = JSON.parse( e.data );

			} catch {

				return; // not ours: ignore the frame, keep the socket

			}

			this._accept( data );

		};
		ws.onclose = () => {

			if ( gen !== this._gen ) return;
			this._ws = null;
			this._retryAt = performance.now() + RETRY_MS;

		};
		// an error is always followed by a close: nothing to do here but keep the console quiet
		ws.onerror = () => {};

	}

	_close() {

		this._gen ++;
		const ws = this._ws;
		this._ws = null;
		if ( ! ws ) return;
		try {

			ws.close( 1000, 'imu off' );

		} catch {

			// already gone

		}

	}

	// ── the payload ─────────────────────────────────────────────────────────

	_accept( data ) {

		if ( ! data || typeof data !== 'object' ) return;
		const quat = data.quat;
		if ( Array.isArray( quat ) && quat.length === 4 && quat.every( Number.isFinite ) ) {

			// continuity: the same rotation can arrive with every sign flipped — take the short way
			let q = norm( quat );
			if ( this._target && dot( q, this._target ) < 0 ) q = q.map( ( v ) => - v );
			if ( ! this._target ) this._q = q.slice();
			this._target = q;
			this._euler = this._eulerAt = null;

		} else if ( Number.isFinite( data.roll ) && Number.isFinite( data.pitch ) && Number.isFinite( data.yaw ) ) {

			// a payload without a quaternion still drives the frame, through the angles
			const e = { roll: data.roll, pitch: data.pitch, yaw: data.yaw };
			if ( ! this._euler ) this._eulerAt = { ...e };
			this._euler = e;
			this._q = this._target = null;

		} else {

			return; // « quat: null » — the unit is mute; the age decides below

		}

		this._at = performance.now();
		this._heard = true;

	}

}

// ── quaternion helpers (w, x, y, z on a plain array: no engine import in a link module) ──────

const dot = ( a, b ) => a[ 0 ] * b[ 0 ] + a[ 1 ] * b[ 1 ] + a[ 2 ] * b[ 2 ] + a[ 3 ] * b[ 3 ];

/** Moves `from` toward `to` by `k` of the great arc, in place: the short way round. */
function slerp( from, to, k ) {

	let cos = dot( from, to );
	let b = to;
	if ( cos < 0 ) {

		b = [ - to[ 0 ], - to[ 1 ], - to[ 2 ], - to[ 3 ] ];
		cos = - cos;

	}

	if ( cos > 0.9995 ) {

		// nearly the same rotation: a straight blend is stable and the normalisation keeps it unit
		for ( let i = 0; i < 4; i ++ ) from[ i ] += ( b[ i ] - from[ i ] ) * k;
		const q = norm( from );
		for ( let i = 0; i < 4; i ++ ) from[ i ] = q[ i ];
		return;

	}

	const theta = Math.acos( clamp( cos, - 1, 1 ) );
	const sin = Math.sin( theta );
	const wa = Math.sin( ( 1 - k ) * theta ) / sin;
	const wb = Math.sin( k * theta ) / sin;
	for ( let i = 0; i < 4; i ++ ) from[ i ] = from[ i ] * wa + b[ i ] * wb;

}

/** The same, on bare angles: yaw takes the short way round the circle. */
function lerpEuler( from, to, k ) {

	if ( ! from ) return { ...to };
	return {
		roll: from.roll + ( to.roll - from.roll ) * k,
		pitch: from.pitch + ( to.pitch - from.pitch ) * k,
		yaw: from.yaw + wrapPi( to.yaw - from.yaw ) * k,
	};

}
