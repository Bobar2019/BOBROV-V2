import * as THREE from '../engine/index.js';
import { KEYS } from '../core/KeyBindings.js';

// Free-fly debug camera: drag (or pointer lock) to look, the movement keys to translate, sprint to
// fly fast; rise / dive lift and lower the eye like they do everywhere else. Every key is the one
// assigned in « Commandes du jeu » (core/KeyBindings.js): « Tourner » swings the view (the same
// rad/s as the stick), « Latéral » slides the eye sideways without turning it.
// The cockpit's « Contrôle Simulateur 3D » pad block (input.sim_gamepad) does the same job with
// its sticks: surge / sway / heave translate, and yaw / pitch turn the view at a steady rate, so
// the pad and the keys add up instead of one taking over from the other.
const LOOK_PER_PIXEL = 0.0022; // mouse sensitivity
const STICK_TURN = 1.6; // rad/s at full stick deflection
const KEY_TURN = 1.8; // rad/s on « Tourner à gauche / à droite »

// shortest way round on the circle: the heading has no end (and the sensor's wraps at ±π)
const wrapPi = ( a ) => Math.atan2( Math.sin( a ), Math.cos( a ) );

export class FlyCamera {

	constructor( camera, dom, input ) {

		this.camera = camera;
		this.dom = dom;
		this.input = input;
		this.yaw = 0;
		this.pitch = 0;
		this.roll = 0; // the horizon's list (rad): the inertial unit lays it on the sensor's
		this.speed = 8;
		this.enabled = true;
		this.velocity = new THREE.Vector3();
		this._fwd = new THREE.Vector3();
		this._right = new THREE.Vector3();

		// the bench's inertial unit (net/ImuBridge) as a remote control: while it holds, the eye's
		// heading, aim and horizon follow the sensor — the mouse, the sticks' turn and the rudder
		// keys stand down, the way the rudder does on the frame — and the keys fly along that aim.
		this.imu = null; // sensor attitude (rad, the frame's own convention) or null
		this._imuTared = false;
		this._imuTare = { yaw: 0, pitch: 0, roll: 0 };

	}

	// The attitude of the bench's BNO085 (net/ImuBridge), or null to give the eye its own aim back.
	// Called every frame with the very same sample while the unit holds: only a change of sample
	// (arming, or the flow handing the eye back) starts a new tare — re-taring on every frame would
	// cancel each step and leave the eye frozen where it was.
	setImuAttitude( attitude ) {

		const next = attitude || null;
		if ( next !== this.imu ) this._imuTared = false;
		this.imu = next;

	}

	/** Lays the sensor's tare afresh on the pose held now (the eye was moved under it). */
	imuRetare() {

		this._imuTared = false;

	}

	setPose( position, yaw, pitch ) {

		this.camera.position.copy( position );
		this.yaw = yaw;
		this.pitch = pitch;
		this.roll = 0; // the pose given here is level; the sensor lays its own list on it next frame
		this.apply();

	}

	apply() {

		this.camera.rotation.set( this.pitch, this.yaw, this.roll, 'YXZ' );

	}

	update( dt ) {

		if ( ! this.enabled ) return;
		const inp = this.input;
		const stick = inp.simCommand();

		// look — the mouse as a displacement, the pad's sticks as a rate. The sticks keep the
		// cockpit's own sense (yaw positive to starboard, pitch positive nose up), so yaw turns the
		// other way here: a stick pushed right swings the view right, exactly like the mouse.
		const look = inp.consumeLook();
		this.yaw -= look.x * LOOK_PER_PIXEL + stick.yaw * STICK_TURN * dt;
		this.pitch -= look.y * LOOK_PER_PIXEL - stick.pitch * STICK_TURN * dt;
		// the rudder keys swing the eye at a steady rate, exactly like the stick's yaw
		if ( KEYS.down( inp, 'turn_left' ) ) this.yaw += KEY_TURN * dt;
		if ( KEYS.down( inp, 'turn_right' ) ) this.yaw -= KEY_TURN * dt;
		this.pitch = Math.max( - 1.55, Math.min( 1.55, this.pitch ) );

		// the bench's inertial unit, last word on the aim: the ROV held in the hand is the stick.
		// The tare is taken once per switch-on, on the pose held here, so arming never swings the
		// view; the mouse and the turn keys are replaced from that point on. The horizon turns
		// opposite to the hull's roll, for the same reason as the walker's: the hull's starboard
		// going down is the ground rising on that side of the eye.
		const imu = this.imu;
		if ( imu ) {

			if ( ! this._imuTared ) {

				this._imuTared = true;
				this._imuTare.yaw = this.yaw - imu.yaw;
				this._imuTare.pitch = this.pitch + imu.pitch;
				this._imuTare.roll = this.roll + imu.roll;

			}
			this.yaw = wrapPi( imu.yaw + this._imuTare.yaw );
			this.pitch = Math.max( - 1.55, Math.min( 1.55, - imu.pitch + this._imuTare.pitch ) );
			this.roll = - imu.roll + this._imuTare.roll;

		} else if ( this.roll !== 0 ) {

			// the mode is off: the horizon comes back level instead of staying tilted for good
			this.roll *= Math.exp( - dt * 8 );
			if ( Math.abs( this.roll ) < 1e-3 ) this.roll = 0;

		}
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
		if ( move.lengthSq() > 0 ) move.normalize(); // a key is always full speed
		move.addScaledVector( this._fwd, stick.surge );
		move.addScaledVector( this._right, stick.sway );
		move.y += stick.heave;
		if ( move.lengthSq() > 1 ) move.normalize(); // keys and sticks together stay inside full speed
		this.velocity.lerp( move.multiplyScalar( speed ), 1 - Math.exp( - dt * 8 ) );
		this.camera.position.addScaledVector( this.velocity, dt );

	}

}
