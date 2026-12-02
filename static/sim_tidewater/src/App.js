import { Vector3, Euler, Color, MathUtils, Mesh } from './engine/index.js';
import { GPU } from './engine/gpu/GPU.js';
import { SunShadows } from './engine/render/Shadows.js';
import { FrameUniforms } from './engine/render/Frame.js';

import { Engine } from './core/Engine.js';
import { Input } from './core/Input.js';
import { KEYS } from './core/KeyBindings.js';
import { CDLOD } from './core/CDLOD.js';
import { G } from './core/Globals.js';
import { Profiler } from './core/Profiler.js';
import { SceneRenderer, LAYERS } from './core/SceneRenderer.js';
import { DEPTH_FORMAT } from './engine/render/SceneRenderer.js';
import { installDebugViews } from './core/DebugViews.js';

import { Atmosphere, SUN_ILLUMINANCE } from './sky/Atmosphere.js';
import { Sky, sunDirectionFromTime } from './sky/Sky.js';
import { Clouds } from './sky/Clouds.js';
import { SkyProClouds } from './sky/SkyProClouds.js';
import { Environment } from './sky/Environment.js';

import { TerrainData } from './world/TerrainData.js';
import { TerrainGPU } from './world/TerrainGPU.js';
import { Terrain } from './world/Terrain.js';
import { computeShoreField } from './world/ShoreField.js';
import { WORLD } from './world/WorldLayout.js';
import { Colliders } from './world/Colliders.js';
import { Village } from './world/Village.js';
import { Reef } from './world/Reef.js';
import { RovModel } from './world/RovModel.js';
import { Rocks } from './world/Rocks.js';
import { Debris } from './world/Debris.js';
import { Wildlife } from './world/wildlife/Wildlife.js';
import { Whale } from './world/marine/Whale.js';

import { OceanFFT } from './ocean/OceanFFT.js';
import { WaterSurface } from './ocean/WaterSurface.js';
import { SeaCurrent } from './ocean/SeaCurrent.js';
import { WaterMaterial } from './ocean/WaterMaterial.js';
import { createFoamTexture } from './ocean/FoamTexture.js';
import { ShoreWaves } from './ocean/ShoreWaves.js';
import { ShoreSim } from './ocean/ShoreSim.js';
import { Caustics } from './ocean/Caustics.js';
import { installUnderwaterLighting } from './ocean/UnderwaterLighting.js';
import { RefractionPass } from './ocean/RefractionPass.js';
import { installGroundBounce } from './materials/GroundBounce.js';
import { LocalLights, addVillageLights, addRovLights } from './materials/LocalLights.js';
import { WaterQuery } from './ocean/WaterQuery.js';
import { Breakers } from './ocean/Breakers.js';
import { SurfFoam } from './ocean/SurfFoam.js';
import { Spray } from './fx/Spray.js';
import { SeaDetail } from './ocean/SeaDetail.js';
import { MarineSnow } from './fx/MarineSnow.js';
import { AirMotes } from './fx/AirMotes.js';

import { Underwater, LENS_REACH } from './post/Underwater.js';
import { PostFX } from './post/PostFX.js';
import { AirHaze } from './post/AirHaze.js';
import { FlyCamera } from './player/FlyCamera.js';
import { Player } from './player/Player.js';
import { RovController } from './player/RovController.js';
import { RovCameras } from './player/RovCameras.js';
import { RealTelemetry } from './net/RealTelemetry.js';
import { ImuBridge } from './net/ImuBridge.js';
import { Vegetation } from './world/Vegetation.js';
import { SoundScape } from './audio/SoundScape.js';
import { updateCameraVelocity, useStaticVelocity } from './post/CameraVelocity.js';
import { RovMenu } from './ui/RovMenu.js';

const _up = new Vector3( 0, 1, 0 );
// SoundScape pans the recorded hull sources at this point: off-world, so nothing is heard
const NO_BOAT_POS = { x: 1e5, y: 0, z: 1e5 };

export class App {

	constructor() {

		this.settings = {
			timeOfDay: 16.2,
			sunAzimuth: 0, // degrees: turns the sun's daily path about the vertical
			timeSpeed: 0, // hours per real second
			exposure: 0.55,
			renderScale: 1, // internal resolution (the temporal upscaler reconstructs the output), Performance tab
		};
		this.qs = new URLSearchParams( location.search );

	}

	async init( onProgress = () => {} ) {

		const qs = this.qs;
		// report a stage, then let the page paint it before the (synchronous) stage work starts
		const progress = async ( p, text, until ) => {

			onProgress( p, text, until );
			if ( typeof requestAnimationFrame === 'function' ) await new Promise( ( r ) => requestAnimationFrame( () => setTimeout( r, 0 ) ) );

		};
		await progress( 0.02, 'Starting WebGPU…' );
		const engine = this.engine = new Engine( document.getElementById( 'app' ) );
		await engine.init();
		// systems take `renderer` first as in the three.js version: it is the Engine now (GPU access is global)
		const renderer = engine;
		const { scene, camera } = engine;
		// the near clip plane is the lens: it slices the water surface at the waterline (see Underwater)
		camera.near = 0.1;
		camera.updateProjectionMatrix();
		this.renderer = renderer;
		this.scene = scene;
		this.camera = camera;

		this.input = new Input( engine.domElement );
		this.fly = new FlyCamera( camera, engine.domElement, this.input );
		this.fly.setPose( new Vector3( 20, 6, - 20 ), Math.PI * 0.9, - 0.12 );

		// ---------------------------------------------------------------- sky
		await progress( 0.04, 'Building the atmosphere…' );
		this.atmosphere = new Atmosphere( renderer );
		this.sky = new Sky( this.atmosphere );
		if ( ! qs.has( 'noClouds' ) ) {

			// sky-pro-webgpu's clouds ("Partly cloudy"); ?oldClouds: the previous ones
			this.clouds = qs.has( 'oldClouds' ) ? new Clouds( renderer, this.atmosphere ) : new SkyProClouds( renderer, this.atmosphere );
			if ( this.clouds.ready ) await this.clouds.ready;
			this.sky.clouds = this.clouds;

		}

		// 3 cascades: 0-10 m (~1 cm texels, fine contact detail), 10-60 m, 60-400 m (rough far shadows);
		// contact-hardening filter sized by the sun's disc on the near cascade. Each cascade's depth range
		// is its light margin (200 m) + its extent, which keeps the depth bias small in metres.
		// Shadows come from the opaque and the late (transparent-pass) layers.
		this.csm = this.shadows = new SunShadows( { size: 2048, splits: [ 10, 60, 400 ], lightMargin: 200, normalBias: [ 0.015, 0.06, 0.3 ], bias: 0.00002 } );
		this.shadows.layerMask = ( 1 << LAYERS.OPAQUE ) | ( 1 << LAYERS.TRANSPARENT );

		this.environment = new Environment( renderer, scene, this.sky );

		// ---------------------------------------------------------------- island
		await progress( 0.06, 'Shaping the island…' );
		this.terrainData = new TerrainData();
		this.colliders = new Colliders();
		// the village flattens building pads into the heightmap: build it before any terrain
		// data is derived (shore field, GPU textures, meshes)
		await progress( 0.12, 'Building the village…' );
		this.village = new Village( { scene, terrain: this.terrainData, colliders: this.colliders } );
		if ( ! qs.has( 'noVeg' ) ) {

			await progress( 0.14, 'Planting the island…' );
			this.vegetation = new Vegetation( { scene, terrain: this.terrainData, village: this.village } );
			useStaticVelocity( this.vegetation.group );

		}

		await progress( 0.19, 'Rolling in the swell…' );
		this.shoreField = computeShoreField( this.terrainData, { res: 512, swellDir: [ WORLD.swellDir.x, WORLD.swellDir.y ] } );
		this.terrainGPU = new TerrainGPU( this.terrainData, this.shoreField );
		// terrain and rocks apply the heightfield sun shadow (long hill shadows) in their own lighting
		this.terrain = new Terrain( { scene, terrainData: this.terrainData, terrainGPU: this.terrainGPU, renderer } );
		this.rocks = new Rocks( { scene, terrain: this.terrain, village: this.village, colliders: this.colliders } );
		// driftwood (CC0 photoscans), wrack, pebbles and village clutter
		this.debris = new Debris( { scene, terrain: this.terrain, village: this.village, vegetation: this.vegetation, rocks: this.rocks, colliders: this.colliders } );
		// these apply the heightfield sun shadow in their own lighting model (see UnderwaterLighting)
		this.terrain.mesh.material.appliesHillShadow = true;
		this.rocks.material.appliesHillShadow = true;

		await progress( 0.23, 'Growing the reef…' );
		this.reef = new Reef( { scene, terrain: this.terrainData, shoreField: this.shoreField } );

		// the bench's vehicle: the work-class frame of bob_rov_3D.glb, with the projectors of
		// projecteur.glb mounted on its nose (RovModel keeps both in the engine's vehicle frame)
		await progress( 0.24, 'Launching the ROV…' );
		this.rov = await RovModel.load();
		scene.add( this.rov.group );

		// ---------------------------------------------------------------- ocean
		await progress( 0.3, 'Simulating the ocean…' );
		this.fft = new OceanFFT( renderer );
		if ( this.reef.setOcean ) this.reef.setOcean( this.fft ); // coral / sea fan sway follows the simulated swell
		this.foamTexture = createFoamTexture( renderer );
		this.oceanLOD = new CDLOD( { gridSize: Number( qs.get( 'G' ) || 32 ), leafSize: 8, levels: 12, minY: - 25, maxY: 25 } );
		this.surface = new WaterSurface( { fft: this.fft, cdlod: this.oceanLOD, foamTexture: this.foamTexture, wake: ! qs.has( 'noWake' ) } );
		// the sea's own set (m/s on world X / Z), read here and handed to the frame every frame
		this.current = new SeaCurrent( Number( qs.get( 'current' ) ?? 1 ) );
		this.surface.terrain = this.terrainGPU;
		this.seaDetail = new SeaDetail();
		this.surface.detail = this.seaDetail;
		this.shore = new ShoreWaves( this.terrainGPU );
		this.surface.shore = this.shore;
		this.caustics = qs.has( 'noCaustics' ) ? null : new Caustics( renderer, this.fft );
		if ( this.caustics ) this.caustics.detail = this.seaDetail;

		if ( ! qs.has( 'noSim' ) ) {

			this.shoreSim = new ShoreSim( renderer, { terrainGPU: this.terrainGPU, shore: this.shore } );
			this.surface.shoreSim = this.shoreSim;
			// WGSL: fn terrainWetness( xz: vec2f, h: f32 ) -> vec2f (x = wetness, y = sand foam)
			this.terrain.wetness = {
				modules: [ this.shoreSim.module ],
				code: /* wgsl */`
fn terrainWetness( xz: vec2f, h: f32 ) -> vec2f {
	let s = shoreSimSample( xz );
	let inside = shoreSimInside( shoreSimUvOf( xz ) );
	// outside the simulated region fall back to a static damp band
	let band = smoothstep( 0.45, 0.0, h );
	// foam left on the sand: the lace the water carried, stranded and popping (ShoreSim.sandFoam)
	return vec2f( max( s.y, band * ( 1.0 - inside ) ), shoreSimSandFoam( xz, s, h ) );
}`,
			};
			this.terrain.finalizeMaterial();
			// surf-zone foam look (whitewater, lace) used by the water shader
			this.surfFoam = new SurfFoam( { shoreSim: this.shoreSim } );
			this.surface.foamShading = ( args ) => this.surfFoam.shading( args );

		}

		// how much of the underwater lighting each group needs (sampler budget, see UnderwaterLighting)
		const underwaterMode = ( root, m ) => root && root.traverse( ( o ) => {

			if ( o.material ) for ( const mat of Array.isArray( o.material ) ? o.material : [ o.material ] ) mat.underwaterLighting = m;

		} );
		underwaterMode( this.village.group, 'lite' );
		underwaterMode( this.rov.group, 'lite' );
		if ( this.vegetation ) underwaterMode( this.vegetation.group, 'none' );

		this.underwaterLighting = installUnderwaterLighting( {
			fft: this.fft, caustics: this.caustics, clouds: this.clouds, terrain: this.terrainGPU,
			shore: this.shore, surface: this.surface, shoreSim: this.shoreSim,
		} );

		// sunlight bounced off the ground (one diffuse bounce, re-baked with the terrain sun shadow)
		installGroundBounce( { terrain: this.terrainGPU, clouds: this.clouds } );
		this.sceneRenderer = new SceneRenderer( engine.meshRenderer, scene, camera );
		// the water's refraction source: the scene below the water only, half resolution
		this.refraction = new RefractionPass( { meshRenderer: engine.meshRenderer, scene, camera, sceneRenderer: this.sceneRenderer, scale: 0.5 } );
		this.sceneRenderer.onBeforeWater = () => this.refraction.render( G.seaLevel.value );
		if ( this.sky.background ) this.sceneRenderer.background = this.sky.background;
		// lanterns, lamp posts, path lights, lit windows, the ROV's projectors and the flashlight (L):
		// nearest few packed into one small uniform array each frame
		this.localLights = new LocalLights();
		addVillageLights( this.localLights, this.village );
		addRovLights( this.localLights, this.rov );
		// rough, large or heavily overdrawn surfaces (ground, rocks, debris, foliage) take the local
		// lights as Lambert only; the village, pier and ROV get the full BRDF (glints on wet wood, metal)
		for ( const root of [ this.terrain.mesh, this.rocks.group, this.debris && this.debris.group, this.vegetation && this.vegetation.group ] ) if ( root ) root.traverse( ( o ) => {

			if ( o.material ) for ( const m of Array.isArray( o.material ) ? o.material : [ o.material ] ) m.localLightsCheap = true;

		} );
		this.waterMaterial = new WaterMaterial( {
			surface: this.surface, sky: this.sky, sceneCopy: this.sceneRenderer.opaqueCopy, sceneDepthHalf: this.sceneRenderer.opaqueDepthHalf.texture, refraction: this.refraction,
			hullMask: this.sceneRenderer.hullMaskRT.texture, hullMaskActive: this.sceneRenderer.hullMaskActive,
		} );
		this.waterMaterial.clouds = this.clouds;
		this.ocean = new Mesh( this.oceanLOD.geometry, this.waterMaterial );
		this.ocean.frustumCulled = false;
		this.ocean.receiveShadow = true;
		this.ocean.layers.set( LAYERS.WATER );
		// Thin alpha-tested meshes (nets, cloth, wire traps) are drawn in the late pass: the screen-space
		// AO and the refraction copy only see the opaque pass, so they neither smear dark AO halos over
		// what is behind them nor receive the noisy AO of their own strands.
		this.scene.traverse( ( o ) => {

			if ( o.isMesh && ( o.name === 'village_fabric' || o.name === 'village_nets' ) ) o.layers.set( LAYERS.TRANSPARENT );

		} );
		// Terrain and water place their vertices in the vertex shader (CDLOD), so three's default motion
		// vectors (previous frame = raw grid position) are garbage there. Both are still in the world or
		// nearly so: camera-only reprojection of the real world position is what the temporal resolve needs.
		// ( the water material writes its own velocity + waterline mask outputs )
		useStaticVelocity( this.terrain.mesh );
		useStaticVelocity( this.rocks.group );
		scene.add( this.ocean );

		this.query = new WaterQuery( renderer, this.surface );

		this.marineSnow = new MarineSnow( { fft: this.fft, query: this.query } );
		scene.add( this.marineSnow.mesh );

		// ---- surf: plunging lips along the beach + spray particles (the breakers emit on the GPU;
		// spray.emit() / emitAlongPoints() for boat bow spray and splashes)
		this.spray = new Spray( renderer, { query: this.query, terrain: this.terrainGPU, sceneCopy: this.sceneRenderer.opaqueCopy, clouds: this.clouds } );
		scene.add( this.spray.mesh );
		if ( this.reef.setSpray ) this.reef.setSpray( this.spray ); // splashes of leaping fish
		this.breakers = new Breakers( renderer, {
			surface: this.surface, shore: this.shore, terrainData: this.terrainData, sky: this.sky,
			spray: this.spray, clouds: this.clouds,
		} );
		scene.add( this.breakers.mesh );
		// dust, pollen, salt aerosol, seed fluff and gnats drifting around the camera
		this.airMotes = new AirMotes( { terrain: this.terrainGPU, clouds: this.clouds, csm: this.csm, reversedDepth: true } );
		scene.add( this.airMotes.mesh );
		// ---- the ROV: a thruster-driven frame (no rigid body, it holds its depth) and its cameras
		this.rovCtl = new RovController( { model: this.rov, query: this.query, terrain: this.terrainData } );
		this.rovCams = new RovCameras( { camera, input: this.input } );
		// the real vehicle on the link, if one answers: its attitude poses the frame (net/RealTelemetry)
		this.real = new RealTelemetry();
		// the bench's BNO085, on its own switch (net/ImuBridge): the socket is only open while the
		// mode is on, and the tare is laid on the heading the frame holds at that instant
		this.imu = new ImuBridge( { getYaw: () => this.rovCtl.yaw, invert: this.real.invert } );
		this.rovMenu = new RovMenu( {
			camera, canvas: engine.domElement,
			onDive: () => this.setRovCamera( 'internal' ),
			onFree: () => this.setRovCamera( 'free' ),
			onExit: () => this.leaveRov(),
			onLights: () => this.toggleRovLights(),
			onChase: () => this.toggleChaseCam(),
		} );
		this.rovMenu.attach( this.rovCtl );
		this.rovActive = false; // is the pilot aboard? (E at the frame)
		// humpback cruising the deep water around the island (model fetched from public/models/whale)
		this.whale = new Whale( { scene, terrain: this.terrainData, query: this.query, spray: this.spray } );
		try {

			await this.whale.load();
			if ( this.reef && this.reef.setWhale ) this.reef.setWhale( this.whale ); // escort fish, foam and slick

		} catch ( e ) {

			console.warn( 'whale model failed to load', e );
			this.whale = null;

		}

		this.player = new Player( { camera, input: this.input, terrain: this.terrainData, colliders: this.colliders, query: this.query, rov: this.rovCtl, reef: this.reef } );
		// birds, beach crabs, sanderlings (after spray / query, which they use)
		this.wildlife = new Wildlife( {
			scene, renderer, terrain: this.terrainData, terrainGPU: this.terrainGPU, shore: this.shore,
			village: this.village, colliders: this.colliders, vegetation: this.vegetation,
			query: this.query, spray: this.spray, csm: this.csm,
		} );
		this.freeCam = qs.has( 'fly' );
		this.eyeUnderwater = false; // lens state: the eye is under the surface (dead band, see update)

		// ---------------------------------------------------------------- post
		await progress( 0.34, 'Preparing the shaders…' );
		this.underwater = new Underwater( {
			depthTexture: this.sceneRenderer.sceneRT.depthTexture, maskTexture: this.sceneRenderer.waterMaskTexture,
			query: this.query, caustics: this.caustics, fft: this.fft,
		} );
		// the camera's height above the water in the same frame (GPU query): decides the side the surface
		// is seen from where the triangle facing can't be trusted
		this.waterMaterial.cameraWaterHeightNode = this.query.cameraState().x;
		// aerial perspective, marine haze and volumetric sun shafts (post)
		this.haze = qs.has( 'noHaze' ) ? null : new AirHaze( {
			depthTexture: this.sceneRenderer.sceneRT.depthTexture, underwater: this.underwater, atmosphere: this.atmosphere,
			sky: this.sky, clouds: this.clouds, terrain: this.terrainGPU, csm: this.csm,
		} );
		this.post = new PostFX( renderer, { sceneRenderer: this.sceneRenderer, camera, underwater: this.underwater, clouds: this.clouds, sunDir: this.atmosphere.sunDir, haze: this.haze } );
		G.exposure.value = this.settings.exposure;
		if ( qs.has( 'scale' ) ) this.settings.renderScale = Number( qs.get( 'scale' ) ) || 1;
		this.setRenderScale( this.settings.renderScale );

		// ---------------------------------------------------------------- audio
		// recorded field recordings (public/audio, credits in public/audio/CREDITS.md); ?noAudio turns it off
		this.audio = qs.has( 'noAudio' ) ? null : new SoundScape();
		this.player.audio = this.audio;
		engine.domElement.addEventListener( 'click', () => {

			if ( window.__ui && window.__ui.isPointerOverUI ) return;
			this.input.requestLock();
			if ( this.audio ) this.audio.resume();

		} );

		this.profiler = new Profiler( renderer );
		this.profiler.track( 'fft rows', this.fft.rowKernel );
		this.profiler.track( 'fft columns', this.fft.columnKernel );
		this.profiler.track( 'sky view', this.atmosphere.skyViewKernel );

		this.updateSun();
		installDebugViews( this );
		window.__app = this;
		this.gpu = GPU; // console / test access

		// ---- compile pipelines asynchronously (keeps the page responsive), then prime a few
		// frames behind the loading screen so any remaining first-use stalls happen there
		// stage weights: in the browser the pipeline compile below takes far longer than everything before it
		await progress( 0.36, 'Compiling shaders…', 0.95 );
		await this.precompile();
		await progress( 0.96, 'Warming up…' );
		for ( let i = 0; i < 2; i ++ ) {

			this.frame( 1 / 60 );
			await GPU.queue.onSubmittedWorkDone();

		}

	}

	// Build every pipeline up front, then wait for the GPU (keeps first-use compiles behind the loading
	// screen). The precompile frame visits every mesh of every pass, hidden or out of view, and the
	// pipelines compile in parallel in the background (GPU.renderPipeline); the refraction pass and
	// the hull mask are forced on so their variants are built too.
	async precompile() {

		const mr = this.engine.meshRenderer;
		const refr = this.refraction.enabled;
		// compute / post pipelines were requested while the systems were built: let them finish first
		// (the frame below would otherwise compile each one again, synchronously); the post chain
		// builds its passes on first use, so build it now
		if ( ! this.post._built ) {

			this.post._build();
			this.post._outW = 0; // as PostFX.beginFrame: size the new targets

		}

		await GPU.pipelinesReady();
		mr.precompiling = true;
		this.refraction.enabled = true;
		const sr = this.sceneRenderer, hm = sr.hullMaskRT;
		if ( sr.hullMasks.length ) mr.render( sr.hullMaskScene, {
			label: 'hull mask', kind: 'color', camera: this.camera, colorViews: [ hm.texture.view() ], colorFormats: hm.formats,
			clearColors: [ [ 0, 0, 0, 0 ] ], depthView: hm.depthTexture.view(), depthFormat: DEPTH_FORMAT, clearDepth: 0, cull: false,
		} );
		try {

			// both water variants: with the hull-mask discard (a hull on screen) and without
			for ( const hull of [ 0, 1 ] ) {

				this.waterMaterial.hullOverride = hull;
				this.frame( 1 / 60 );

			}

		} catch ( e ) {

			console.warn( 'precompile failed', e );

		}

		this.waterMaterial.hullOverride = null;
		mr.precompiling = false;
		this.refraction.enabled = refr;
		await GPU.pipelinesReady();
		await GPU.queue.onSubmittedWorkDone();

	}

	// ---------------------------------------------------------------- sun / sky

	updateSun() {

		const s = this.settings;
		const dir = sunDirectionFromTime( s.timeOfDay ).applyAxisAngle( _up, MathUtils.degToRad( s.sunAzimuth || 0 ) );
		// the sky is always scattered sunlight, even with the sun below the horizon (twilight)
		this.atmosphere.sunDir.value.copy( dir );
		// below the horizon the moon takes over as the key light
		const night = MathUtils.smoothstep( - dir.y, 0.02, 0.18 );
		G.night.value = night;
		this.sky.starIntensity.value = night;
		const moon = new Vector3( - dir.x, Math.abs( dir.y ) * 0.8 + 0.25, - dir.z ).normalize();
		this.sky.moonDir.value.copy( moon );

		// key light: the sun until it is well below the horizon (it gives no direct light in
		// twilight anyway), then the moon
		const light = dir.y > - 0.07 ? dir : moon;
		G.sunDir.value.copy( light );

	}

	applyAtmosphereReadback() {

		const a = this.atmosphere;
		if ( ! a.sunTransmittance ) return;
		const sunTrue = a.sunDir.value;
		const sunUp = sunTrue.y > - 0.07; // same switch as updateSun()
		const T = a.sunTransmittance;
		const horizonFade = MathUtils.smoothstep( sunTrue.y, - 0.03, 0.02 );
		let c;
		if ( sunUp ) c = new Color( T[ 0 ], T[ 1 ], T[ 2 ] ).multiplyScalar( SUN_ILLUMINANCE * horizonFade );
		else c = new Color( 0.6, 0.7, 1.0 ).multiplyScalar( 0.12 * G.night.value );
		G.sunColor.value.copy( c );
		const irr = a.skyIrradiance;
		const nightAmb = 0.012 * G.night.value;
		G.skyIrradiance.value.setRGB( irr[ 0 ] + nightAmb * 0.6, irr[ 1 ] + nightAmb * 0.7, irr[ 2 ] + nightAmb );
		G.horizonColor.value.setRGB( a.horizon[ 0 ], a.horizon[ 1 ], a.horizon[ 2 ] );

	}

	// T: let the day run (about 8 minutes per day) or stop it
	toggleTime() {

		const s = this.settings;
		if ( s.timeSpeed !== 0 ) {

			this._timeSpeed = s.timeSpeed;
			s.timeSpeed = 0;

		} else {

			s.timeSpeed = this._timeSpeed || 0.05;

		}

		if ( this.ui ) {

			this.ui.s.advance = s.timeSpeed !== 0;
			this.ui.ui.refresh();
			this.ui.ui.toast( s.timeSpeed !== 0 ? 'Time running' : 'Time paused' );

		}

	}

	// Free (debug) camera on F. Inside the ROV it switches between the onboard camera (Caméra
	// Interne) and the free flight around the frame (Caméra Libre, the default); on foot it is the
	// walker's free camera, and the walker resumes where he is left.
	setFreeCam( on ) {

		if ( on === this.freeCam ) return;
		this.freeCam = on;
		this.fly.velocity.set( 0, 0, 0 );
		if ( on ) {

			if ( this.rovActive ) {

				// just off the frame's shoulder, looking at it
				this.rovCams.setMode( 'free' );
				const pose = this.rovCams.freePose( this.rovCtl, {} );
				this.fly.setPose( pose.position, pose.yaw, pose.pitch );

			} else {

				const e = new Euler().setFromQuaternion( this.camera.quaternion, 'YXZ' );
				this.fly.setPose( this.camera.position.clone(), e.y, e.x );

			}

		} else if ( this.rovActive ) {

			// the frame keeps the controls either way; only an eye that was let loose (the free flight)
			// has to come back aboard — a rig the pilot picked, Caméra Interne or caméra de suivi, stays
			if ( this.rovCams.mode === 'free' ) this.rovCams.setMode( 'internal' );

		} else {

			this.dropPlayerAtCamera();

		}

	}

	// ---------------------------------------------------------------- ROV

	// E at the frame (or the context menu): the pilot takes the ROV. `camera` is where to look from
	// once aboard — Caméra Libre by default, Caméra Interne when the menu asks to dive straight in,
	// caméra de suivi when the pad's « Caméra de suivi » button asks for the shot.
	enterRov( camera = 'free' ) {

		if ( this.rovActive ) return;
		const p = this.player;
		this.rovActive = true;
		this.rovCtl.driven = true;
		// where to put the walker back when he steps out (if the frame is still within reach)
		this._onFoot = { mode: p.mode, position: p.position.clone(), yaw: p.yaw, pitch: p.pitch };
		this.setRovCamera( camera );
		if ( this.ui ) this.ui.ui.toast( camera === 'internal' ? 'ROV · caméra interne'
			: camera === 'chase' ? 'ROV · caméra de suivi'
			: 'ROV · caméra libre   —   clic droit pour plonger' );

	}

	// E (or the menu): back on foot. Onto the old spot if the frame has not left it, else into the
	// water beside it.
	leaveRov() {

		if ( ! this.rovActive ) return;
		const r = this.rovCtl, p = this.player;
		this.rovActive = false;
		r.driven = false;
		r.throttle = r.steer = r.sway = r.vertical = 0;
		this.rovCams.setMode( 'free' );
		this.freeCam = false;
		this.fly.velocity.set( 0, 0, 0 );

		const back = this._onFoot;
		if ( back && Math.hypot( back.position.x - r.position.x, back.position.z - r.position.z ) < 30 ) {

			p.mode = back.mode;
			p.position.copy( back.position );
			p.yaw = back.yaw;
			p.pitch = back.pitch;

		} else {

			// far from the pier: a dive exit, surfacing beside the frame
			p.mode = 'swim';
			p.position.set( r.position.x + 1.4, ( r.waterH || 0 ) - 0.5, r.position.z + 1.4 );
			p.yaw = r.yaw + Math.PI;
			p.pitch = - 0.1;
			p.waterH = p.waterMean = r.waterH || 0;
			if ( this.audio ) this.audio.splash( 0.6, p.position );

		}

		p.velocity.set( 0, 0, 0 );
		p._camY = null;
		if ( this.ui ) this.ui.ui.toast( 'Sortie du ROV' );

	}

	// 'internal' (Caméra Interne: onboard, the keys drive the frame), 'free' (Caméra Libre, the free
	// flight around it) or 'chase' (Caméra de suivi: the eye bolted to the hull where the free flight
	// left it). Asking for one of them from the pier takes the ROV first.
	setRovCamera( mode ) {

		if ( ! this.rovActive ) {

			this.enterRov( mode );
			return;

		}

		if ( mode === 'internal' ) {

			this.rovCams.setMode( 'internal' );
			this.setFreeCam( false );

		} else if ( mode === 'chase' ) {

			// the latch reads the free flight's pose: make sure the eye is actually there first, so a
			// press from the onboard camera or from the pier still gives a shot behind the frame
			if ( ! this.freeCam ) this.setFreeCam( true );
			this.rovCams.setMode( 'chase', this.rovCtl );
			this.setFreeCam( false );

		} else this.setFreeCam( true );

	}

	// The simulator's « Caméra de suivi » (pad button): the eye latches where the free flight left it,
	// then the hull carries it — so the controls come back to the frame (keys and cockpit pad fly it)
	// while the shot stays the one the pilot had lined up. Pressing it again gives the eye back.
	toggleChaseCam() {

		if ( this.rovCams.mode === 'chase' ) {

			this.setRovCamera( 'free' );
			if ( this.ui ) this.ui.ui.toast( 'ROV · caméra libre' );
			return;

		}

		// from the pier the press takes the frame too, and enterRov() has its own word for it
		if ( ! this.rovActive ) {

			this.enterRov( 'chase' );
			return;

		}

		this.setRovCamera( 'chase' );
		if ( this.ui ) this.ui.ui.toast( 'ROV · caméra de suivi   —   les commandes sont au cadre' );

	}

	// The bench's inertial unit (« Centrale inertielle », net/ImuBridge): the BNO085's attitude poses
	// the frame over its WebSocket, the socket only living as long as the mode does. Switching on
	// tares the heading on the frame's own, so the model never spins on the press; switching off
	// hands roll, pitch and heading back to the keys, and the rudder picks up where the sensor left it.
	toggleImu() {

		if ( ! this.imu ) return;
		const on = this.imu.toggle();
		if ( this.ui ) {

			const key = KEYS.label( 'imu' );
			this.ui.ui.toast( on ? `Centrale inertielle : armée   —   le ROV en main pilote le ROV 3D, la marche et le vol (${ key } pour rendre la main)`
				: 'Centrale inertielle : arrêtée   —   les touches pilotent le ROV' );

		}

	}

	// P, or the right-click menu
	toggleRovLights() {

		const on = ! this.rov.lightsOn;
		this.rov.setLights( on );
		if ( this.ui ) this.ui.ui.toast( on ? 'Projecteurs allumés' : 'Projecteurs éteints' );

	}

	// the pilot's keys: the same ones that dive and rise while swimming
	_readRovInput( dt ) {

		const inp = this.input;
		const pad = inp.padCommand();
		let throttle = 0, steer = 0, vertical = 0, sway = 0;
		if ( KEYS.down( inp, 'forward' ) ) throttle = KEYS.down( inp, 'sprint' ) ? 1 : 0.7;
		if ( KEYS.down( inp, 'back' ) ) throttle = - 0.7;
		// the rudder and the sway thrusters are two separate channels: « Tourner » writes the
		// heading only, « Latéral » slides the hull only (positive sway = starboard, the
		// controller's own sign)
		if ( KEYS.down( inp, 'turn_left' ) ) steer += 1;
		if ( KEYS.down( inp, 'turn_right' ) ) steer -= 1;
		if ( KEYS.down( inp, 'strafe_left' ) ) sway -= 1;
		if ( KEYS.down( inp, 'strafe_right' ) ) sway += 1;
		if ( KEYS.down( inp, 'rise' ) ) vertical += 1;
		if ( KEYS.down( inp, 'dive' ) ) vertical -= 1;
		// the pad has the last word on an axis it deflects (and only on that one): a stick left
		// resting at its centre never fights the keys, and an axis wired on the cockpit's side
		// moves the same channel the keys move
		if ( pad.throttle ) throttle = pad.throttle;
		if ( pad.steer ) steer = pad.steer;
		if ( pad.vertical ) vertical = pad.vertical;
		this.rovCtl.setInput( throttle, steer, dt, vertical, sway );

	}

	// Leaving the free camera: the player continues from where the camera is, facing the same way,
	// and falls from there (swimming at once if the camera is under water).
	dropPlayerAtCamera() {

		const p = this.player, c = this.camera.position;
		const e = new Euler().setFromQuaternion( this.camera.quaternion, 'YXZ' );
		p.yaw = e.y;
		p.pitch = MathUtils.clamp( e.x, - 1.5, 1.5 );
		// the bench's unit may be posing the walker: its tare moves with the pose the camera
		// just gave it, or the drop would snap the view back to the old heading
		p.imuRetare();
		p.velocity.set( 0, 0, 0 );
		const ground = Math.max( this.terrainData.heightAt( c.x, c.z ), this.colliders.groundHeightAt( c.x, c.z, c.y ) );
		const water = this.cameraWaterHeight ?? 0;
		if ( c.y < water ) {

			p.mode = 'swim';
			p.position.set( c.x, Math.max( c.y - 0.16, ground + 0.3 ), c.z );

		} else {

			// drop from where the camera is: gravity brings you down onto the ground or a deck, or into
			// the sea (the walker starts swimming once it is out of its depth)
			p.mode = 'walk';
			p.position.set( c.x, Math.max( c.y - 1.62, ground ), c.z );
			p.grounded = false;

		}

		p.waterH = water;
		p.waterMean = water;

	}

	// ---------------------------------------------------------------- loop

	start() {

		this.engine.start( ( dt, t ) => this.frame( dt, t ) );

	}

	updateFPS( dt ) {

		const f = this._fps || ( this._fps = { el: document.getElementById( 'fps' ), acc: 0, n: 0, worst: 0 } );
		f.acc += dt;
		f.n ++;
		f.worst = Math.max( f.worst, dt );
		if ( f.acc >= 0.5 ) {

			const fps = f.n / f.acc;
			let text = `${ fps.toFixed( 0 ) } fps · ${ ( 1000 * f.acc / f.n ).toFixed( 1 ) } ms · max ${ ( f.worst * 1000 ).toFixed( 1 ) } ms`;
			if ( this.profiler && this.profiler.enabled ) {

				const p = this.profiler.result;
				text += ` · GPU c ${ p.compute.toFixed( 2 ) } r ${ p.render.toFixed( 2 ) }`;

			}

			if ( f.el ) f.el.textContent = text;
			this.fps = fps;
			f.acc = 0;
			f.n = 0;
			f.worst = 0;

		}

	}

	frame( dt ) {

		const t0 = performance.now();
		this._frame( dt );
		const ms = performance.now() - t0;
		this.cpuMs = this.cpuMs === undefined ? ms : this.cpuMs * 0.95 + ms * 0.05;

	}

	_frame( dt ) {

		GPU.beginFrame();
		FrameUniforms.fields.frameIndex.value = GPU.frame;
		const s = this.settings;
		this.updateFPS( dt );
		G.dt.value = dt;
		G.time.value += dt;
		if ( s.timeSpeed !== 0 ) s.timeOfDay = ( s.timeOfDay + dt * s.timeSpeed + 24 ) % 24;

		// ---- the real frame on the link, before the cameras read the pose: the onboard view then
		// follows its roll, pitch and heading, and so does the model seen from the free camera
		// the bench's unit first: its attitude, when it is fresh, is the one the frame keeps — the
		// link's own handover then stands aside rather than fighting it
		if ( this.imu ) {

			this.imu.update( dt );
			this.rovCtl.setImuAttitude( this.imu.attitude() );
			// the same unit drives the walker, who is a control stick of its own: it tares the
			// sensor on its heading and its look. While the pilot is aboard it is parked, so it is
			// left alone (leaveRov() puts it back on the spot it held).
			if ( this.player ) this.player.setImuAttitude( this.rovActive ? null : this.imu.rawAttitude() );
			// and the free flight: the ROV held in the hand steers the eye while it flies — the
			// keys only translate along that aim. Every view has its own tare, so switching between
			// them never swings the camera.
			if ( this.fly ) this.fly.setImuAttitude( this.freeCam ? this.imu.rawAttitude() : null );

		}
		if ( this.real ) {

			this.real.update( dt );
			this.rovCtl.setExternalAttitude( this.rovCtl.imu ? null : this.real.attitude() );

		}

		// ---- the ROV / the walker (the vehicle first, so the cameras follow this frame's pose)
		// one read of the cockpit's two pad blocks per frame, before any key or pad test below:
		// input.gamepad flies the frame (in _readRovInput), input.sim_gamepad drives the scene here
		// and in FlyCamera — the two never mix, as the cockpit keeps them apart in its settings
		this.input.pollPads();
		// every key here is the one the player assigned in « Commandes du jeu »: KEYS.hit() only
		// asks whether that command's code (and its fixed pair) went down this frame
		if ( KEYS.hit( this.input, 'free_cam' ) || this.input.simHit( 'sim_cam_free' ) ) this.setFreeCam( ! this.freeCam );
		if ( KEYS.hit( this.input, 'pause_time' ) ) this.toggleTime();
		// the pad's « Vue interne » boards the frame the way the menu's Caméra Interne does
		if ( KEYS.hit( this.input, 'internal_view' ) || this.input.simHit( 'sim_view_internal' ) ) this.setRovCamera( 'internal' );
		// « Caméra de suivi »: the eye is bolted to the hull where the free flight left it, and the
		// frame takes the controls back — the same press releases it
		if ( KEYS.hit( this.input, 'chase_cam' ) || this.input.simHit( 'sim_cam_chase' ) ) this.toggleChaseCam();
		// « Centrale inertielle »: the BNO085 poses the frame over its WebSocket while the mode is
		// on — opened on this press, closed on the next. Thrust, sway and depth stay the keys'.
		if ( KEYS.hit( this.input, 'imu' ) ) this.toggleImu();
		// the pilot's flashlight, or the ROV's projectors while he is aboard. The simulator's
		// « Projecteurs » button always works the frame's projectors, from any camera.
		const padLight = this.input.simHit( 'sim_light' );
		if ( KEYS.hit( this.input, 'lights' ) || padLight ) {

			if ( this.rovActive || padLight ) this.toggleRovLights();
			else {

				const on = this.localLights.toggleFlashlight();
				if ( this.ui ) this.ui.ui.toast( on ? 'Flashlight on' : 'Flashlight off' );

			}

		}

		if ( KEYS.hit( this.input, 'mute' ) && this.audio ) {

			this.audio.setMuted( ! this.audio.muted );
			if ( this.ui ) this.ui.ui.toast( this.audio.muted ? 'Sound off' : 'Sound on' );

		}
		if ( this.rovActive ) {

			if ( KEYS.hit( this.input, 'interact' ) ) this.leaveRov();

		} else if ( ! this.freeCam && this.player.nearRov && KEYS.hit( this.input, 'interact' ) ) {

			this.enterRov();

		}

		// the sea's set, before the frame moves: the controller carries the hull with it and lets the
		// flow past the frame shake its attitude a little (see SeaCurrent / RovController)
		this.current.update( dt );
		this.rovCtl.current.copy( this.current.vec );

		if ( this.rovActive && ! this.freeCam ) {

			// at the onboard camera: the keys drive the frame
			this._readRovInput( dt );
			this.rovCtl.update( dt );
			this.rovCams.update( dt, this.rovCtl );

		} else {

			// nobody at the controls: the frame drifts; the free camera or the walker moves
			this.rovCtl.update( dt );
			if ( this.freeCam ) this.fly.update( dt );
			else this.player.update( dt );

		}

		// the mark the hull leaves on the surface, from the pose the controller has just written: the
		// trail is on this frame, not the one before (foam band and rings, see WakeSim)
		if ( this.surface.wake ) this.surface.wake.update( dt, this.rovCtl );

		this.updateSun();

		this.atmosphere.update( dt, this.camera.position.y );
		this.applyAtmosphereReadback();

		// ---- water simulation
		this.fft.update( dt );
		this.seaDetail.update( dt );
		this.query.setCamera( this.camera.position.x, this.camera.position.z );
		this.rovCtl.queueQueries();
		this.query.update();
		if ( this.query.cpuValid ) {

			const h0 = this.query.cpu[ 0 ];
			const h = Number.isFinite( h0 ) ? h0 : ( this.cameraWaterHeight ?? 0 );
			G.cameraUnderwater.value = this.camera.position.y < h - LENS_REACH ? 1 : 0;
			G.cameraWaterHeight.value = h;
			this.cameraWaterHeight = h;

		}

		// Is the eye above or below the surface? Onboard the ROV it floats a few centimetres above the
		// swell, and the height compared against is a read-back that steps by about as much: taken
		// bare, the lens, the flare and the underwater mix flip every other frame and the droplets
		// never dry. Keep the crossing on a dead band, and onboard measure it against the level the
		// frame rides rather than against the stepped answer. « Onboard » is the internal camera only:
		// the chase eye sits outside the hull and takes the surface as it finds it, like the free flight.
		const onboard = this.rovActive && this.rovCams.mode === 'internal' && this.rovCtl;
		const eyeLevel = onboard ? this.rovCtl.surface : ( this.cameraWaterHeight ?? 0 );
		const eyeDepth = this.camera.position.y - eyeLevel;
		this.eyeUnderwater = eyeDepth < ( this.eyeUnderwater ? 0.05 : - 0.05 );
		// How hard the swell washes the lens: full on the waterline, nothing a hand's width above it.
		// Onboard, it is the frame floating that decides — its eye only sits a few centimetres over
		// the surface and stops crossing it once up, so height alone left the lens dry nine seconds
		// after every ascent.
		const floating = onboard && this.rovCtl.depth < 0.05;
		const wash = this.eyeUnderwater ? 0
			: ( floating ? 1 : MathUtils.clamp( 1 - eyeDepth / LENS_REACH, 0, 1 ) );

		if ( this.caustics ) this.caustics.update();
		// drawn while any part of the view can be under water (the specks above the surface are dropped)
		this.marineSnow.update( this.camera, this.camera.position.y < ( this.cameraWaterHeight ?? 0 ) + LENS_REACH );
		this.airMotes.update( dt, this.camera, this.cameraWaterHeight ?? 0 );
		if ( this.shoreSim ) this.shoreSim.update();
		this.underwaterLighting.update( this.camera );
		this.breakers.update( this.camera );
		this.spray.update();
		if ( this.clouds ) this.clouds.update( dt, this.camera );
		this.environment.update( dt );

		// ---- world
		this.oceanLOD.update( this.camera );
		this.terrain.update( this.camera );
		this.rocks.update( this.camera );
		this.debris.update( this.camera );
		this.reef.update( dt, this.camera.position );
		this.village.update( dt );
		if ( this.vegetation ) this.vegetation.update( dt, this.camera );
		if ( this.whale ) this.whale.update( dt, this.camera );
		this.wildlife.update( dt, this.camera, this.freeCam || this.rovActive ? null : this.player );
		this.localLights.update( this.camera, dt );

		// ---- render
		G.exposure.value = s.exposure;
		updateCameraVelocity( this.camera );
		this.post.lens.update( dt, this.eyeUnderwater, wash );
		if ( this.post.flare ) {

			this.post.flare.setDepthHeight( this.sceneRenderer.sceneRT.height );
			this.post.flare.update( this.camera, dt, { aboveWater: ! this.eyeUnderwater } );

		}

		// the post chain sets the TAAU jitter + internal size and writes the camera into the frame
		// uniforms (setFrameCamera); shadows then render with this frame's sun and camera
		this.post.beginFrame();
		this.underwater.updateCamera( this.camera );
		this.shadows.render( this.scene, this.engine.meshRenderer, this.shadows.update( this.camera, G.sunDir.value ) );
		this.sceneRenderer.render();
		if ( this.post.flare ) this.post.flare.kernel.dispatch( 1 );
		this.post.render();
		this.post.endFrame();
		GPU.submit();
		this.profiler.update( dt );

		this.updateAudio( dt );
		if ( this.ui ) this.ui.update( dt );
		this.input.endFrame();

	}

	// Internal render resolution relative to the output (0.5..1), set by hand: changing it re-creates
	// the scene / post / cloud targets, so nothing adjusts it automatically.
	setRenderScale( v ) {

		const scale = MathUtils.clamp( Math.round( v * 20 ) / 20, 0.5, 1 );
		this.settings.renderScale = scale;
		this.post.setScale( scale );
		if ( this.clouds ) this.clouds.resolutionScale = scale;

	}

	updateAudio( dt ) {

		if ( ! this.audio || ! this.audio.enabled ) return;
		const cam = this.camera;
		const p = cam.position;
		const f = this._af || ( this._af = { fwd: new Vector3(), up: new Vector3() } );
		cam.getWorldDirection( f.fwd );
		f.up.set( 0, 1, 0 ).applyQuaternion( cam.quaternion );
		const h = this.cameraWaterHeight ?? 0;
		const coast = this.terrainData.coastDistance( p.x, p.z ).d;
		this.audio.update( dt, {
			listener: { position: p, forward: f.fwd, up: f.up },
			underwater: this.eyeUnderwater ? 1 : 0,
			depthBelowSurface: Math.max( 0, h - p.y ),
			surfIntensity: Math.min( 1, this.shore.amplitude.value / 0.6 ),
			distanceToShore: Math.abs( coast ),
			coastDistance: coast,
			waveHeight: this.shore.amplitude.value * 2,
			windSpeed: G.windSpeed.value,
			windDir: G.windDir.value,
			daylight: 1 - G.night.value,
			nearPier: Math.abs( p.x - WORLD.pier.x ) < 12 && p.z > WORLD.pier.zStart - 5 && p.z < WORLD.pier.zEnd + 8,
			// the boat is gone: the hull sources stay parked far away, so the engine, rush and lapping
			// beds stay silent
			boat: { active: false, rpm: 0, speed: 0, position: NO_BOAT_POS },
		} );

	}

}
