import { Vector2 } from '../engine/index.js';

// The sea's own set: one global current for the bay, a speed on world X and Z (m/s) that everything
// drifting in the water is carried by. Here only the ROV feels it (RovController adds it to the
// hull's own velocity and lets the flow shake the frame a little) — the swimmers, the whale and the
// fish keep their own motion.
//
// The default set is gentle, a quarter of a knot: it walks a frame a few metres a minute, which is
// what a diver notices, while the thrusters (2.6 m/s) still dominate. It is swung slowly by two
// gusts of different periods, so a drifting frame never runs a straight line (and the wake it draws
// curves). `?current=` scales the whole thing, 0 turns the sea still.
const SPEED = 0.24; // m/s, mean over a gust cycle
const BEARING = 0.85; // rad, the direction it sets toward on (world X, Z)

export class SeaCurrent {

	constructor( scale = 1 ) {

		this.scale = scale;
		this.vec = new Vector2( 0, 0 ); // m/s: x = world X, y = world Z
		this._t = 0;
		this.update( 0 );

	}

	// a slow swell of speed (~50 s and ~23 s) and a slower swing of the bearing (~90 s)
	update( dt ) {

		this._t += dt;
		const t = this._t;
		const gust = 1 + 0.22 * Math.sin( t * 0.125 ) + 0.1 * Math.sin( t * 0.27 + 1.1 );
		const swing = 0.25 * Math.sin( t * 0.07 + 0.4 ) + 0.1 * Math.sin( t * 0.19 );
		const a = BEARING + swing;
		const s = SPEED * gust * this.scale;
		this.vec.set( Math.sin( a ) * s, Math.cos( a ) * s );

	}

	get speed() {

		return this.vec.length();

	}

}
