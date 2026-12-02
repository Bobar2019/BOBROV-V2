import { Vector4 } from '../engine/index.js';
import { UniformBlock, ShaderModule } from '../engine/webgpu.js';

// The ROV's wake: the band of foam it leaves along the track it ran on the surface, and the rings
// that spread from every point of that track (their envelope is the wake's own V). Read by the
// water shader through WaterSurface.wake, like the whale's marks.
//
// WGSL (`wake`):
//   fn wakeDisplacement( xz: vec2f ) -> vec3f            (x, z horizontal, y height, world space)
//   fn wakeFragment( xz: vec2f ) -> WakeField            (.slopes, .foam, .aeration)
//
// A handful of analytic segments in a small uniform array — no texture, no render target, nothing
// to clear: trail[ i ] = ( x, z, age in seconds, speed 0..1 ). Slot 0 is the hull itself, so the
// foam always reaches the frame however far it has moved since the last point was laid; the rest
// are laid newest first, an age below zero marking an unused slot. The water shader pays a single
// distance test outside the reach of the trail and returns.
const POINTS = 12; // 1 live head + 11 laid points
const SPACING = 0.8; // m travelled between two laid points
const LIFE = 6; // s a point keeps feeding the surface
const REACH = 18; // m: nothing is evaluated further than this from the hull
const ARM = 1.5; // m/s the crests of the rings travel outward
const SPEED_FULL = 1.6; // m/s at which the foam is at full strength on the gpu side

const block = new UniformBlock( 'WakeTrail', {
	trail: [ `vec4f[${ POINTS }]`, new Array( POINTS ).fill( 0 ).map( () => new Vector4( 0, 0, - 1, 0 ) ) ],
}, { label: 'wakeTrail' } );
// three-style handle: wakeTrail.array[ k ].set( x, z, age, speed )
export const wakeTrail = { get array() { return block.fields.trail.value; } };

const f = ( x ) => Number( x ).toFixed( 3 );

export const wakeModule = new ShaderModule( {
	name: 'wake',
	uniforms: block,
	uniformName: 'wake',
	code: /* wgsl */`
struct WakeField {
	disp: vec3f,      // world displacement of the surface (x, z horizontal, y height)
	slopes: vec2f,    // d(height)/dx, d(height)/dz — added to the wind waves' slopes
	foam: f32,
	aeration: f32,
};

// The track is a polyline: for each of its segments, take the foot of the perpendicular from p,
// and let both the foam (a band that widens behind the hull) and the ring (a crest travelling away
// from the point that was laid there) fall off from it.
fn wakeField( p: vec2f ) -> WakeField {

	var o: WakeField;
	o.disp = vec3f( 0.0 );
	o.slopes = vec2f( 0.0 );
	o.foam = 0.0;
	o.aeration = 0.0;

	let head = wake.trail[ 0 ];
	if ( head.w <= 0.001 ) { return o; }
	let dh = p - head.xy;
	if ( dot( dh, dh ) > ${ f( REACH * REACH ) } ) { return o; }

	var height = 0.0;
	var slopes = vec2f( 0.0 );
	var push = vec2f( 0.0 );
	var foam = 0.0;
	var air = 0.0;

	for ( var i = 0; i < ${ POINTS - 1 }; i ++ ) {

		let a = wake.trail[ i ];
		let b = wake.trail[ i + 1 ];
		if ( b.z < 0.0 ) { break; }
		let seg = b.xy - a.xy;
		let l2 = dot( seg, seg );
		let t = select( 0.0, clamp( dot( p - a.xy, seg ) / max( l2, 1e-4 ), 0.0, 1.0 ), l2 > 1e-6 );
		let rel = p - ( a.xy + seg * t );
		let dist = length( rel );
		let dir = rel / max( dist, 1e-3 );
		let age = mix( a.z, b.z, t );
		let fade = sat( 1.0 - age / ${ f( LIFE ) } );
		let keep = fade * fade * mix( a.w, b.w, t );

		// the band along the track: it spreads and thins out behind the hull
		let band = sat( 1.0 - dist / ( 0.42 + age * 0.36 ) );
		foam = max( foam, band * band * keep );
		air = max( air, band * keep * 0.5 );

		// the ring from that point: a crest that has travelled r = ARM * age outward, in a wave
		// packet that also widens as it runs, so the rings cross each other behind the hull
		let r = ${ f( ARM ) } * age;
		let ring = sat( 1.0 - abs( dist - r ) / ( 0.5 + age * 0.45 ) );
		let amp = ring * ring * keep;
		let phase = ( dist - r ) * 2.6;
		height += amp * sin( phase ) * 0.11;
		slopes += dir * ( amp * cos( phase ) * 0.11 * 2.6 );
		// water is heaped into a crest: the surface points are pulled toward it (choppiness)
		push -= dir * ( amp * cos( phase ) * 0.05 );

	}

	o.foam = sat( foam );
	o.aeration = sat( air );
	o.disp = vec3f( push.x, clamp( height, - 0.3, 0.3 ), push.y );
	o.slopes = slopes;
	return o;

}

fn wakeDisplacement( p: vec2f ) -> vec3f { return wakeField( p ).disp; }

fn wakeFragment( p: vec2f ) -> WakeField { return wakeField( p ); }
`,
} );

const smoothstep = ( a, b, x ) => {

	const t = Math.min( 1, Math.max( 0, ( x - a ) / ( b - a ) ) );
	return t * t * ( 3 - 2 * t );

};

// CPU side: lays a point behind the hull and uploads the trail. Fed by App._frame() with the
// controller's pose, once the controller has written it — the wake then belongs to the frame of
// the render, not to the one before.
export class WakeSim {

	constructor() {

		this.points = []; // laid behind the hull, newest first: { x, z, age, speed }
		this.strength = 0; // 0..1: how much of the hull is still at the surface
		this.speed = 0; // m/s over the ground, thrust and set together

	}

	// what the water shader composes with: WaterSurface holds the instance, not the module
	get module() {

		return wakeModule;

	}

	update( dt, rov ) {

		if ( ! rov ) return;
		// the hull makes a wake while it runs on the surface; once it is under, what it left ages out
		const wet = 1 - smoothstep( 0.08, 0.5, rov.depth || 0 );
		this.strength += ( wet - this.strength ) * ( 1 - Math.exp( - dt * 2.5 ) );

		// the wake follows the frame over the ground, so the sea's set counts as much as the
		// thrusters: a frame held still in a current still draws its band through the water
		const c = rov.current;
		const vx = rov.velocity.x + ( c ? c.x : 0 );
		const vz = rov.velocity.z + ( c ? c.y : 0 );
		this.speed = Math.hypot( vx, vz );
		const level = Math.min( 1, this.speed / SPEED_FULL );

		const p = this.points;
		for ( let i = 0; i < p.length; i ++ ) p[ i ].age += dt;
		while ( p.length && p[ p.length - 1 ].age > LIFE ) p.pop();

		// a point every SPACING travelled: a hull held still lays none, and its foam dies out
		const head = p[ 0 ];
		const x = rov.position.x, z = rov.position.z;
		if ( this.strength > 0.05 && ( ! head || Math.hypot( x - head.x, z - head.z ) > SPACING ) ) {

			p.unshift( { x, z, age: 0, speed: level } );
			if ( p.length > POINTS - 1 ) p.pop();

		}

		// slot 0 is the hull itself; below the surface it carries no speed, so no foam is made there
		// and only what the frame left behind keeps fading out
		const u = wakeTrail.array;
		u[ 0 ].set( x, z, 0, this.strength > 0.05 ? level : 0 );
		for ( let i = 1; i < POINTS; i ++ ) {

			const e = p[ i - 1 ];
			if ( e ) u[ i ].set( e.x, e.z, e.age, e.speed );
			else u[ i ].set( 0, 0, - 1, 0 );

		}

	}

	// Forget everything at once (a frame taken off the water and put back elsewhere).
	clear() {

		this.points.length = 0;
		this.strength = 0;
		const u = wakeTrail.array;
		for ( let i = 0; i < POINTS; i ++ ) u[ i ].set( 0, 0, - 1, 0 );

	}

}
