import * as THREE from '../engine/index.js';
import { KEYS } from '../core/KeyBindings.js';

// Free-fly debug camera: drag (or pointer lock) to look, the movement keys to translate, sprint to
// fly fast; rise / dive lift and lower the eye like they do everywhere else. Every key is the one
// assigned in « Commandes du jeu » (core/KeyBindings.js): « Tourner » swings the view (the same
// rad/s as the stick), « Latéral » slides the eye sideways without turning it.
// The cockpit's « Contrôle Simulateur 3D » pad block (input.sim_gamepad) does the same job with
// its sticks: surge / sway / heave translate, and yaw / pitch turn the view at a steady rate, so
// the pad and the keys add up instead of one taking over from the other.
// The bench's inertial unit (net/ImuBridge) is a third pad: its list turns the eye and its trim
// lifts or lowers it, on the same two channels as « Tourner » and « Monter / Plonger ». The eye
// never goes under the seabed: the terrain's height under it is a floor.
const LOOK_PER_PIXEL = 0.0022; // mouse sensitivity
const STICK_TURN = 1.6; // rad/s at full stick deflection
const KEY_TURN = 1.8; // rad/s on « Tourner à gauche / à droite »
const FLOOR_CLEAR = 1.2; // m the eye keeps above the seabed

export class FlyCamera {

	constructor( camera, dom, input, floorAt = null ) {

		this.camera = camera;
		this.dom = dom;
		this.input = input;
		this.floorAt = floorAt; // (x, z) => seabed height, or null where there is none to keep off
		this.yaw = 0;
		this.pitch = 0;
		this.speed = 8;
		this.enabled = true;
		this.velocity = new THREE.Vector3();
		this._fwd = new THREE.Vector3();
		this._right = new THREE.Vector3();

		// the bench's pad channels, exactly as the walker reads them (see Player)
		this.sticks = null; // { turn, lift } in -1..1, or null while the unit is not driving
		this.lift = 0; // the trim, held between frames so a mute link eases back to level

	}

	/** The bench's pad channels (net/ImuBridge), or null to give the keys back. */
	setImuSticks( sticks ) {

		this.sticks = sticks || null;

	}

	setPose( position, yaw, pitch ) {

		this.camera.position.copy( position );
		this.yaw = yaw;
		this.pitch = pitch;
		this.apply();

	}

	apply() {

		this.camera.rotation.set( this.pitch, this.yaw, 0, 'YXZ' );

	}

	update( dt ) {

		if ( ! this.enabled ) return;
		const inp = this.input;
		const stick = inp.simCommand();
		const pad = this.sticks;

		// look — the mouse as a displacement, the pad's sticks as a rate. The sticks keep the
		// cockpit's own sense (yaw positive to starboard, pitch positive nose up), so yaw turns the
		// other way here: a stick pushed right swings the view right, exactly like the mouse.
		const look = inp.consumeLook();
		this.yaw -= look.x * LOOK_PER_PIXEL + stick.yaw * STICK_TURN * dt;
		this.pitch -= look.y * LOOK_PER_PIXEL - stick.pitch * STICK_TURN * dt;
		// the rudder keys swing the eye at a steady rate, exactly like the stick's yaw; the bench's
		// list writes the same channel, so a laid-down vehicle turns the eye and a centred one leaves
		// the keys alone
		if ( KEYS.down( inp, 'turn_left' ) ) this.yaw += KEY_TURN * dt;
		if ( KEYS.down( inp, 'turn_right' ) ) this.yaw -= KEY_TURN * dt;
		if ( pad && pad.turn ) this.yaw += pad.turn * KEY_TURN * dt;
		this.pitch = Math.max( - 1.55, Math.min( 1.55, this.pitch ) );
		this.apply();

		// translation — in the view's own frame, as the keys do it
		const fast = KEYS.down( inp, 'sprint' );
		const speed = this.speed * ( fast ? 6 : 1 );
		this.camera.getWorldDirection( this._fwd );
		this._right.crossVectors( this._fwd, this.camera.up ).normalize();
		const move = new THREE.Vector3();
		if ( KEYS.down( inp, 'forward' ) ) move.add( this._fwd );
		if ( KEYS.down( inp, 'back' ) ) move.sub( this._fwd );
		if ( KEYS.down( inp, 'strafe_right' ) ) move.add( this._right );
		if ( KEYS.down( inp, 'strafe_left' ) ) move.sub( this._right );
		if ( KEYS.down( inp, 'rise' ) ) move.y += 1;
		if ( KEYS.down( inp, 'dive' ) ) move.y -= 1;
		// the bench's trim lifts and lowers the eye, and eases back to level when the link goes mute
		this.lift += ( ( pad ? pad.lift : 0 ) - this.lift ) * ( 1 - Math.exp( - dt * 6 ) );
		if ( Math.abs( this.lift ) > 1e-3 ) move.y += this.lift;
		if ( move.lengthSq() > 0 ) move.normalize(); // a key is always full speed
		move.addScaledVector( this._fwd, stick.surge );
		move.addScaledVector( this._right, stick.sway );
		move.y += stick.heave;
		if ( move.lengthSq() > 1 ) move.normalize(); // keys and sticks together stay inside full speed
		this.velocity.lerp( move.multiplyScalar( speed ), 1 - Math.exp( - dt * 8 ) );
		this.camera.position.addScaledVector( this.velocity, dt );

		// the seabed is a floor: the eye keeps FLOOR_CLEAR above it and the downward speed dies there
		if ( this.floorAt ) {

			const floor = this.floorAt( this.camera.position.x, this.camera.position.z ) + FLOOR_CLEAR;
			if ( Number.isFinite( floor ) && this.camera.position.y < floor ) {

				this.camera.position.y = floor;
				if ( this.velocity.y < 0 ) this.velocity.y = 0;

			}

		}

	}

}
