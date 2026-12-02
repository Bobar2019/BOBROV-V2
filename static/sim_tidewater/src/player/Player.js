import * as THREE from '../engine/index.js';
import { WORLD } from '../world/WorldLayout.js';
import { KEYS } from '../core/KeyBindings.js';

const EYE = 1.62;
const SWIM_EYE = EYE * 0.1; // eyes above the body's float point while swimming
const RADIUS = 0.3;
const HEIGHT = 1.75;
// water depth (mean level over the feet) where you start swimming / find your feet again
const SWIM_DEPTH = 1.35;
const STAND_DEPTH = 1.1;
// rad/s of the keyboard's own turn (the rudder keys): the mouse still aims the view
const TURN_RATE = 1.8;

const _v = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _e = new THREE.Euler( 0, 0, 0, 'YXZ' );

// shortest way round on the circle: the heading has no end (and the sensor's wraps at ±π)
const wrapPi = ( a ) => Math.atan2( Math.sin( a ), Math.cos( a ) );

// First-person walker / swimmer.
//   walk : capsule on terrain + walkable colliders, wading slows you down
//   swim : floats with the head at the surface; look down + forward (or dive) to dive, rise to surface
//
// The bench's vehicle is the ROV: it is taken at the frame itself (the interact key next to it) and
// driven by App/RovController, which owns the camera while the pilot is aboard. Every key comes
// from « Commandes du jeu » (core/KeyBindings.js).
export class Player {

	constructor( { camera, input, terrain, colliders, query, rov = null, reef = null, audio = null } ) {

		this.camera = camera;
		this.input = input;
		this.terrain = terrain;
		this.colliders = colliders;
		this.query = query;
		this.rov = rov;
		this.reef = reef;
		this.audio = audio;

		this.mode = 'walk';
		const start = WORLD.start || WORLD.spawn;
		this.position = new THREE.Vector3().copy( start.position );
		// standing on whatever is there (the pier deck), not in it
		this.position.y = Math.max( terrain.heightAt( this.position.x, this.position.z ), colliders ? colliders.groundHeightAt( this.position.x, this.position.z, 50 ) : - Infinity );
		this.velocity = new THREE.Vector3();
		this.yaw = start.yaw;
		this.pitch = start.pitch ?? - 0.05;
		this.roll = 0; // the horizon's list (rad): the inertial unit lays it on the sensor's
		this.grounded = false;
		this.bob = 0;
		this.stepDist = 0;
		this.waterH = 0;
		this.waterMean = null; // water level low-passed over the passing waves (mode decisions)
		this.wade = 0;
		// eye height easing between modes (critically damped offset from the mode's eye height)
		this.camOff = 0;
		this.camOffV = 0;
		this._camY = null;
		this.floating = true; // swimming at the surface (riding the waves) vs. free under water
		this.slot = query.allocate( 'player', 1 );
		this.prompt = null;
		this.nearRov = false;
		this.surface = 'sand';
		this.wasUnder = false;

		// the bench's inertial unit (net/ImuBridge) as a control: while it holds, the walker's own
		// heading and look follow the sensor. The tare is laid on the heading, the look and the
		// horizon the walker has the instant it takes over, so switching the mode on never swings
		// the view — and the mouse and the turn keys stand down, the way the rudder does on the frame.
		this.imu = null; // sensor attitude (rad, the frame's own convention) or null
		this._imuTared = false;
		this._imuTare = { yaw: 0, pitch: 0, roll: 0 };

	}

	// The attitude of the bench's BNO085 (net/ImuBridge), or null to give the walker its own sight
	// back. Called every frame with the very same sample while the unit holds: only a change of
	// sample starts a new tare — re-taring on every frame would cancel each step and leave the
	// walker's heading frozen where it stood when the mode was armed.
	setImuAttitude( attitude ) {

		const next = attitude || null;
		if ( next !== this.imu ) this._imuTared = false;
		this.imu = next;

	}

	/**
	 * Lays the sensor's tare afresh on the pose held now. Used when the sight was moved under it —
	 * dropping back from the free camera, for instance — so the walker does not snap back to where
	 * the tare was taken.
	 */
	imuRetare() {

		this._imuTared = false;

	}

	// view direction in world space (for casting); works in every mode
	getViewDir( out ) {

		return out.set( 0, 0, - 1 ).applyQuaternion( this.camera.quaternion );

	}

	// ------------------------------------------------------------------ helpers

	waterHeight() {

		const q = this.query;
		if ( ! q.cpuValid ) return 0;
		const h = q.cpu[ this.slot * 4 ];
		return Number.isFinite( h ) ? h : this.waterH || 0;

	}

	groundAt( x, z, maxY ) {

		let g = this.terrain.heightAt( x, z );
		const c = this.colliders.groundHeightAt( x, z, maxY );
		if ( c > g ) g = c;
		if ( this.reef && this.reef.floorHeightAt ) g = Math.max( g, this.reef.floorHeightAt( x, z ) );
		return g;

	}

	// within reach of the ROV's frame? (E takes it, handled by App)
	rovInReach() {

		if ( ! this.rov ) return false;
		const bp = this.rov.toWorld( this.rov.model.boardPoint, _v );
		const d = Math.hypot( bp.x - this.position.x, bp.z - this.position.z );
		const dy = Math.abs( bp.y - this.position.y );
		return d < 4.2 && dy < 3.2;

	}

	// ------------------------------------------------------------------ update

	update( dt ) {

		const inp = this.input;
		this.query.setPoint( this.slot, this.position.x, this.position.z );
		this.waterH = this.waterHeight();
		this.waterMean = this.waterMean === null ? this.waterH : this.waterMean + ( this.waterH - this.waterMean ) * ( 1 - Math.exp( - dt / 4 ) );
		this.prompt = null;

		const look = inp.consumeLook();
		this.yaw -= look.x * 0.0022;
		this.pitch = THREE.MathUtils.clamp( this.pitch - look.y * 0.0022, - 1.5, 1.5 );
		// « Tourner à gauche / à droite » also swings the walker and the swimmer: the same two
		// commands as the ROV's rudder, and the lateral keys only slide (see updateWalk/Swim)
		const turn = ( KEYS.down( inp, 'turn_left' ) ? 1 : 0 ) - ( KEYS.down( inp, 'turn_right' ) ? 1 : 0 );
		if ( turn ) this.yaw += turn * TURN_RATE * dt;

		// the bench's inertial unit, last word on the sight: heading, look and horizon follow the
		// sensor, so what the mouse and the turn keys just wrote is replaced — the same arbitration
		// as the rudder on the frame. The tare is taken once per switch-on, on the pose held here.
		// The horizon takes the list the other way round from the hull's roll: the hull lays its
		// starboard down, the eye sees the ground rise on that side, so the eye turns opposite.
		const imu = this.imu;
		if ( imu ) {

			if ( ! this._imuTared ) {

				this._imuTared = true;
				this._imuTare.yaw = this.yaw - imu.yaw;
				this._imuTare.pitch = this.pitch + imu.pitch;
				this._imuTare.roll = this.roll + imu.roll;

			}
			this.yaw = wrapPi( imu.yaw + this._imuTare.yaw );
			this.pitch = THREE.MathUtils.clamp( - imu.pitch + this._imuTare.pitch, - 1.5, 1.5 );
			this.roll = - imu.roll + this._imuTare.roll;

		} else if ( this.roll !== 0 ) {

			// the mode is off: the horizon comes back level instead of staying tilted for good
			this.roll *= Math.exp( - dt * 8 );
			if ( Math.abs( this.roll ) < 1e-3 ) this.roll = 0;

		}

		this.nearRov = this.rovInReach();
		if ( this.nearRov ) this.prompt = { key: KEYS.label( 'interact' ), text: 'Prendre le ROV' };

		const prevMode = this.mode;
		if ( this.mode === 'walk' ) this.updateWalk( dt );
		else this.updateSwim( dt );

		// camera. Wading out of your depth, finding your feet again or climbing out on a ladder
		// changes the eye height: ease the view there (critically damped) instead of jumping
		const eye = this.position.clone();
		if ( this.mode === 'walk' ) eye.y += EYE + Math.sin( this.bob ) * 0.035 * ( 1 - 0.6 * this.wade );
		else eye.y += SWIM_EYE;
		if ( this._camY === null || this.camera.position.y !== this._camY ) {

			// something else drove the camera since our last frame (free camera, the ROV): start fresh
			this.camOff = 0;
			this.camOffV = 0;

		} else if ( this.mode !== prevMode ) {

			this.camOff = this._camY - eye.y;

		}

		const w = 6, e = Math.exp( - w * dt ), j = ( this.camOffV + w * this.camOff ) * dt;
		this.camOff = ( this.camOff + j ) * e;
		this.camOffV = ( this.camOffV - w * j ) * e;
		eye.y += this.camOff;
		this.camera.position.copy( eye );
		this._camY = this.camera.position.y;
		this.camera.quaternion.setFromEuler( _e.set( this.pitch, this.yaw, this.roll ) );

	}

	updateWalk( dt ) {

		const inp = this.input;
		_fwd.set( - Math.sin( this.yaw ), 0, - Math.cos( this.yaw ) );
		_right.set( - _fwd.z, 0, _fwd.x );
		const wish = new THREE.Vector3();
		if ( KEYS.down( inp, 'forward' ) ) wish.add( _fwd );
		if ( KEYS.down( inp, 'back' ) ) wish.sub( _fwd );
		if ( KEYS.down( inp, 'strafe_right' ) ) wish.add( _right );
		if ( KEYS.down( inp, 'strafe_left' ) ) wish.sub( _right );
		if ( wish.lengthSq() > 0 ) wish.normalize();

		const depth = this.waterH - this.position.y; // water depth at the feet
		const wade = THREE.MathUtils.clamp( depth / 1.2, 0, 1 );
		this.wade = wade;
		const sprint = KEYS.down( inp, 'sprint' );
		const speed = ( sprint ? 6.2 : 3.0 ) * THREE.MathUtils.lerp( 1, 0.42, wade );
		const accel = this.grounded ? 14 : 2.5;
		const k = 1 - Math.exp( - accel * dt );
		this.velocity.x += ( wish.x * speed - this.velocity.x ) * k;
		this.velocity.z += ( wish.z * speed - this.velocity.z ) * k;

		if ( this.grounded && KEYS.hit( inp, 'rise' ) && depth < 0.9 ) {

			this.velocity.y = 4.6;
			this.grounded = false;

		}

		this.velocity.y -= 9.81 * dt;
		// water drag while wading
		if ( depth > 0 ) this.velocity.multiplyScalar( Math.exp( - dt * depth * 0.8 ) );

		const p = this.position;
		const old = p.clone();
		p.addScaledVector( this.velocity, dt );
		this.colliders.resolveCapsule( p, RADIUS, HEIGHT, 0.4 );
		const g = this.groundAt( p.x, p.z, p.y + 0.45 );
		if ( p.y <= g ) {

			p.y = g;
			if ( this.velocity.y < 0 ) this.velocity.y = 0;
			this.grounded = true;

		} else {

			this.grounded = p.y - g < 0.06;

		}

		// head bob + footsteps
		const moved = Math.hypot( p.x - old.x, p.z - old.z );
		if ( this.grounded ) {

			this.bob += moved * 2.4;
			this.stepDist += moved;
			const stride = sprint ? 0.9 : 0.62;
			if ( this.stepDist > stride ) {

				this.stepDist = 0;
				this.surface = this.surfaceType( depth );
				if ( this.audio ) this.audio.footstep( this.surface );

			}

		}

		// out of your depth -> swim. Wading in, the body lifts into the floating position at the
		// surface and the view eases down to it (update()); falling in off the pier plunges under
		// and floats back up.
		if ( this.waterMean - p.y > SWIM_DEPTH ) {

			const wadedIn = this.grounded;
			this.mode = 'swim';
			if ( wadedIn ) p.y = Math.max( p.y, this.waterH - SWIM_EYE + 0.1 );
			this.velocity.y = wadedIn ? 0 : Math.max( this.velocity.y * 0.3, - 2.5 );
			if ( this.audio ) this.audio.splash( wadedIn ? 0.2 : 0.5, p );

		}

	}

	surfaceType( depth ) {

		const p = this.position;
		if ( depth > 0.12 ) return 'water';
		const onWood = this.colliders.groundHeightAt( p.x, p.z, p.y + 0.1 ) > this.terrain.heightAt( p.x, p.z ) + 0.05;
		if ( onWood ) return 'wood';
		const h = this.terrain.heightAt( p.x, p.z );
		if ( h < 0.6 ) return 'wetsand';
		if ( h > 3.6 ) return 'grass';
		return 'sand';

	}

	updateSwim( dt ) {

		const inp = this.input;
		const p = this.position;
		const surfaceY = this.waterH;
		// look-relative movement (diving follows the view)
		_fwd.set( 0, 0, - 1 ).applyEuler( _e.set( this.pitch, this.yaw, 0 ) );
		_right.set( - Math.cos( this.yaw ), 0, Math.sin( this.yaw ) ).negate();
		const wish = new THREE.Vector3();
		if ( KEYS.down( inp, 'forward' ) ) wish.add( _fwd );
		if ( KEYS.down( inp, 'back' ) ) wish.sub( _fwd );
		if ( KEYS.down( inp, 'strafe_right' ) ) wish.add( _right );
		if ( KEYS.down( inp, 'strafe_left' ) ) wish.sub( _right );
		if ( KEYS.down( inp, 'rise' ) ) wish.y += 1;
		if ( KEYS.down( inp, 'dive' ) ) wish.y -= 1;
		if ( wish.lengthSq() > 0 ) wish.normalize();

		const atSurface = this.floating && p.y > surfaceY - 0.45;
		// at the surface the forward key along a level view keeps you on top; looking down dives
		if ( atSurface && wish.y > - 0.25 && ! KEYS.down( inp, 'dive' ) ) wish.y = Math.max( wish.y, 0 );

		const sprint = KEYS.down( inp, 'sprint' );
		const speed = sprint ? 2.5 : 1.5;
		const k = 1 - Math.exp( - dt * 3.0 );
		this.velocity.lerp( wish.multiplyScalar( speed ), k );

		// A swimmer at the surface floats with the head riding the waves; one who dives stays where
		// they swim to (neutral buoyancy, nothing pulls them back up) until they swim up to the
		// surface again.
		const eyeTarget = surfaceY - SWIM_EYE + 0.1; // eyes ~10 cm above the water; waves still wash over
		const diving = KEYS.down( inp, 'dive' ) || ( KEYS.down( inp, 'forward' ) && this.pitch < - 0.35 ) || wish.y < - 0.1;
		if ( diving ) this.floating = false;
		else if ( p.y > eyeTarget - 0.15 ) this.floating = true;
		if ( this.floating ) {

			p.y += ( eyeTarget - p.y ) * ( 1 - Math.exp( - dt * 5 ) );
			if ( this.velocity.y > 0 ) this.velocity.y *= 0.5;

		}

		p.addScaledVector( this.velocity, dt );
		p.y = Math.min( p.y, surfaceY + 0.05 );
		this.colliders.resolveCapsule( p, RADIUS, 1.0, 0 );
		const g = this.groundAt( p.x, p.z, p.y + 0.3 );
		if ( p.y < g + 0.25 ) p.y = g + 0.25;

		// strokes / bubbles
		this.stepDist += this.velocity.length() * dt;
		if ( this.stepDist > 1.3 ) {

			this.stepDist = 0;
			if ( this.audio ) this.audio.swimStroke();

		}

		const under = this.camera.position.y < surfaceY - 0.05;
		if ( under !== this.wasUnder && this.audio ) {

			if ( under ) this.audio.submerge();
			else this.audio.emerge();

		}

		this.wasUnder = under;

		// shallow enough to stand -> walk (update() eases the view up to standing height). The mean
		// level decides, so a passing wave doesn't flip you between swimming and standing.
		if ( this.waterMean - g < STAND_DEPTH ) {

			this.mode = 'walk';
			p.y = g;
			this.velocity.set( this.velocity.x, 0, this.velocity.z );

		}

		// ladders on the pier: climb out when swimming into them
		if ( this.colliders.boxes ) {

			for ( const b of this.colliders.boxes ) {

				if ( b.tag !== 'ladder' ) continue;
				if ( Math.hypot( b.center.x - p.x, b.center.z - p.z ) < 1.1 ) {

					this.prompt = { key: KEYS.label( 'rise' ), text: 'Climb ladder' };
					if ( KEYS.down( inp, 'rise' ) || KEYS.down( inp, 'forward' ) ) {

						const top = this.colliders.groundHeightAt( b.center.x, b.center.z, 10 );
						if ( top > p.y ) {

							p.y += dt * 1.6;
							if ( p.y > top - 1.0 ) {

								// step onto the deck
								const deck = WORLD.pier.deckHeight;
								p.set( b.center.x - Math.sign( b.center.x - WORLD.pier.x ) * 1.2, deck, b.center.z );
								this.mode = 'walk';
								this.velocity.set( 0, 0, 0 );

							}

						}

					}

					break;

				}

			}

		}

	}

}
