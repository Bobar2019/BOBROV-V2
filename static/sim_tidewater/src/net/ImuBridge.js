// The bench's inertial unit, live. The BNO085 rides in the telemetry frame the cockpit already
// decodes (app/protocol.py: quat = w, x, y, z); /api/sim/imu republishes it over a WebSocket, and
// this bridge poses the simulated frame with it while « Centrale inertielle » is on. Nothing is
// connected the rest of the time: the socket is opened on the switch and closed on it.
//
// Only the attitude comes from the sensor. The thrusters, the depth and the sea stay the
// simulator's: RovController keeps the surge, the sway and the heave, and hands the frame back to
// its own trim the moment no fresh frame arrives. The eyes are consumers too — the walker on foot
// (Player) and the free flight (FlyCamera) take the sensor's heading, aim and horizon as their
// control, taring them on their own pose, and drop back to the mouse as soon as the frames stop.
// Held in the hand, the vehicle is a remote control: what it does on the bench, the views do here.
//
// The first usable frame after switching on is a tare: whatever heading the sensor reads on the
// bench becomes the heading the model had at that instant, so taking the unit over never spins the
// frame. Every later frame is a delta from there, which is also what keeps the model's own compass
// (absolute, in the scene's world) usable.
//
// A frame older than FRESH_MS releases the frame altogether — an unplugged probe, a silent serial
// link or a dropped socket must not freeze the model. The socket itself is retried on its own.

import { decode, ROLL_SIGN, PITCH_SIGN, YAW_SIGN } from './RealTelemetry.js';

const PATH = '/api/sim/imu';
const FRESH_MS = 500; // a frame older than this and the keys have the attitude back
const RETRY_MS = 1500; // reconnection cadence while the mode is on and the socket is down
const SMOOTH_HZ = 12; // slerp toward the newest sample (~80 ms: the network's jitter, not the motion)

const clamp = ( v, a, b ) => ( v < a ? a : v > b ? b : v );
const wrapPi = ( a ) => Math.atan2( Math.sin( a ), Math.cos( a ) );
const norm = ( q ) => {

	const n = Math.hypot( q[ 0 ], q[ 1 ], q[ 2 ], q[ 3 ] );
	return n > 0 ? [ q[ 0 ] / n, q[ 1 ] / n, q[ 2 ] / n, q[ 3 ] / n ] : [ 1, 0, 0, 0 ];

};

/** The endpoint on the page's own origin: `wss` behind the HTTPS listener WebGPU needs. */
function endpoint() {

	if ( typeof location === 'undefined' ) return PATH;
	return `${ location.protocol === 'https:' ? 'wss' : 'ws' }://${ location.host }${ PATH }`;

}

export class ImuBridge {

	/**
	 * @param {object}   options
	 * @param {function} options.getYaw  the frame's heading right now — the tare's base
	 * @param {object}   options.invert  the scene's axis sense, shared with RealTelemetry
	 */
	constructor( { getYaw = null, invert = null } = {} ) {

		this.active = false; // the switch: off, nothing is connected and nothing is posed
		this.state = 'off'; // 'off' | 'waiting' (socket up, no usable frame) | 'live'
		this.invert = invert; // live reference: the settings' switches apply at once

		this._getYaw = getYaw;
		this._ws = null;
		this._gen = 0; // a late event from a closed socket is ignored
		this._retryAt = 0;
		this._at = 0; // performance.now() of the last usable frame
		this._heard = false; // a sample has been held since the switch-on
		this._tared = false; // the first usable frame of this switch-on is the tare
		this._tare = 0; // sensor yaw → model heading at the tare

		this._q = null; // smoothed sensor quaternion [w, x, y, z]
		this._target = null; // the newest sample
		this._euler = null; // quaternion-less payload: { roll, pitch, yaw } (rad)
		this._eulerAt = null; // the smoothed one, while the payload carries angles

		this._out = { roll: 0, pitch: 0, yaw: 0 }; // what the controller is handed (tared)
		this._raw = { roll: 0, pitch: 0, yaw: 0 }; // the sensor's own, untared: the walker tares itself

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

	/** Drops every sample held: the next frame after a switch-on starts the tare afresh. */
	_forget() {

		this._heard = false;
		this._tared = false;
		this._at = 0;
		this._tare = 0;
		this._q = this._target = this._euler = this._eulerAt = null;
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
		const roll = this._sign( 'roll' ) * ROLL_SIGN * raw.roll;
		const pitch = this._sign( 'pitch' ) * PITCH_SIGN * raw.pitch;
		const yaw = this._sign( 'heading' ) * YAW_SIGN * raw.yaw;

		// the tare: the first frame names the heading the model already has on the bench
		if ( ! this._tared ) {

			this._tared = true;
			this._tare = this._base() - yaw;

		}

		this._raw.roll = roll;
		this._raw.pitch = pitch;
		this._raw.yaw = yaw;

		this._out.roll = roll;
		this._out.pitch = pitch;
		this._out.yaw = wrapPi( yaw + this._tare );

	}

	/** The attitude to pose the frame with (rad, the controller's own convention), or null. */
	attitude() {

		return this.active && this.state === 'live' ? this._out : null;

	}

	/** The sensor's own attitude, untared (rad, the same convention): for a consumer with its own tare. */
	rawAttitude() {

		return this.active && this.state === 'live' ? this._raw : null;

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

	/** The model's heading when the unit takes over: the tare's base. */
	_base() {

		const yaw = this._getYaw ? Number( this._getYaw() ) : 0;
		return Number.isFinite( yaw ) ? wrapPi( yaw ) : 0;

	}

	_sign( axis ) {

		return this.invert && this.invert[ axis ] ? - 1 : 1;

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
