import { storage } from './utils/storage.js';

const BUCKET = 32; // samples per stored min / max pair, under a millisecond
const HISTORY = 30; // s of signal kept, enough for the previous bar at the slowest tempo

// onset detection works on short blocks of samples
const BLOCK = 64;
const GATE = 0.01; // -40 dBFS, quieter sounds are ignored
const RATIO = 3; // a block this many times louder than the recent level starts a note
const AVERAGE_TIME = 0.1; // s, how fast the recent level follows the signal
const REFRACTORY = 0.06; // s, at most one onset in this time (shorter at fast subdivisions)

const STATS_COUNT = 16; // onsets in the timing statistics
const STATS_AGE = 10; // s, older onsets drop out of the statistics

// calibration: the microphone listens to the clicks from the speakers
export const CALIBRATION_HITS = 8;
const CALIBRATION_MAX = 0.4; // s, longest round trip accepted
const CALIBRATION_SPREAD = 0.008; // s, hits must agree within this
const CALIBRATION_TIMEOUT = 12; // s

// Listens to the microphone in the metronome's audio context: keeps the signal for the scope,
// finds the onsets of played notes and matches them to the clicks.
// All times are seconds of the audio context. Signal and onset times are as recorded, so they lag
// the clicks by `latency` (output plus input); `toClickTime` takes it off.
// Emits `devices` when the list of inputs may have changed and `change` when the latency or the
// state of a measurement changes.
export class MicScope extends EventTarget {
    #sound;
    #model;
    #run = 0;
    #worklet = null; // promise of the loaded module
    #nodes = null; // { stream, source, tap, sink }

    sampleRate = 48000;
    capacity = 0;
    min = null; // ring buffers of min / max per bucket, indexed by global bucket number % capacity
    max = null;
    newest = -1; // global number of the newest bucket

    clicks = []; // { time, beat, subBeat, interval }, as scheduled
    onsets = []; // recorded times of played notes

    input = storage.get('scopeInput') || ''; // deviceId of the microphone, '' is the browser default
    devices = []; // [{ id, label }] of the audio inputs
    latency = null; // s, measured by calibration of the current input; estimated while null
    #estimate = 0;
    error = null;
    calibration = null; // { hits, until, stopAfter } while measuring the latency
    message = null; // { text, ok } result of the last measurement

    // onset detector
    #average = 0;
    #previousLevel = 0;
    #lastOnset = -Infinity;

    constructor(sound, model) {
        super();
        this.#sound = sound;
        this.#model = model;

        sound.addEventListener('click', ({ detail }) => {
            this.clicks.push(detail);
            const old = detail.time - HISTORY;
            while (this.clicks.length && this.clicks[0].time < old) this.clicks.shift();
        });
        navigator.mediaDevices?.addEventListener?.('devicechange', () => this.refreshDevices());
        this.#loadLatency();
    }

    get isRunning() {
        return this.#nodes !== null;
    }

    // s, what the browser reports, used until the latency is measured or set
    get estimate() {
        return this.#estimate;
    }

    get totalLatency() {
        return this.latency ?? this.#estimate;
    }

    // Inputs differ a lot in latency, so each keeps its own calibration.
    #loadLatency() {
        const saved = storage.get('scopeLatency');
        const latency = saved && typeof saved === 'object' ? saved[this.input] : null;
        this.latency = Number.isFinite(latency) ? latency : null;
    }

    #saveLatency(latency) {
        const saved = storage.get('scopeLatency');
        const all = { ...(saved && typeof saved === 'object' ? saved : {}) };
        if (latency == null) {
            delete all[this.input];
        } else {
            all[this.input] = latency;
        }
        storage.set('scopeLatency', all);
        this.latency = latency;
        this.#changed();
    }

    // s for the current input, set by hand; null goes back to the estimate
    setLatency(value) {
        this.message = null;
        this.#saveLatency(value == null ? null : Math.min(Math.max(value, 0), CALIBRATION_MAX));
    }

    #changed() {
        this.dispatchEvent(new Event('change'));
    }

    async setInput(id) {
        this.cancelCalibration();
        this.input = id;
        storage.set('scopeInput', id);
        this.#loadLatency();
        this.#changed();
        if (this.isRunning) {
            this.stop();
            await this.start();
        }
    }

    // Labels are only exposed once the microphone has been allowed, so the list is refreshed after it starts.
    async refreshDevices() {
        let devices = [];
        try {
            devices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'audioinput');
        } catch {
            // insecure context
        }
        // Chrome adds virtual 'default' and 'communications' twins of real devices
        this.devices = devices
            .filter(({ deviceId }) => deviceId && deviceId !== 'default' && deviceId !== 'communications')
            .map((device, index) => ({ id: device.deviceId, label: device.label || `Microphone ${index + 1}` }));
        this.dispatchEvent(new Event('devices'));
    }

    #open() {
        // processing meant for calls smears the attacks and fights the clicks
        const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
        if (this.input) audio.deviceId = { exact: this.input };

        return navigator.mediaDevices.getUserMedia({ audio }).catch((error) => {
            // the chosen device was unplugged: fall back to the default one
            if (this.input && (error.name === 'OverconstrainedError' || error.name === 'NotFoundError')) {
                this.input = '';
                storage.set('scopeInput', '');
                this.#loadLatency();
                return this.#open();
            }
            throw error;
        });
    }

    // time of the click grid that a recorded time belongs to
    toClickTime(time) {
        return time - this.totalLatency;
    }

    // recorded time of the newest sample, null before any
    get head() {
        return this.newest < 0 ? null : ((this.newest + 1) * BUCKET) / this.sampleRate;
    }

    async start() {
        if (this.isRunning) return;
        const run = ++this.#run;
        this.error = null;

        try {
            if (!navigator.mediaDevices?.getUserMedia) {
                throw new Error('Microphone needs https or localhost');
            }
            const context = this.#sound.context;
            await context.resume();
            this.#worklet = this.#worklet || context.audioWorklet.addModule('scope-worklet.js');
            await this.#worklet;

            const stream = await this.#open();
            if (run !== this.#run) {
                stream.getTracks().forEach((track) => track.stop());
                return;
            }

            const source = context.createMediaStreamSource(stream);
            const tap = new AudioWorkletNode(context, 'scope-tap', { numberOfOutputs: 1 });
            const sink = context.createGain(); // silent, only keeps the tap pulled by the destination
            sink.gain.value = 0;
            source.connect(tap).connect(sink).connect(context.destination);
            tap.port.onmessage = ({ data }) => this.#receive(data);

            this.#nodes = { stream, source, tap, sink };
            this.#reset(context.sampleRate);
            const trackLatency = stream.getAudioTracks()[0]?.getSettings().latency || 0;
            this.#estimate = (context.outputLatency || 0) + (context.baseLatency || 0) + trackLatency;
            this.refreshDevices();
            this.#changed();
        } catch (error) {
            this.#worklet = null;
            if (run === this.#run) {
                this.error = error.name === 'NotAllowedError' ? 'Microphone blocked' : error.message || error.name;
                this.calibration = null;
                this.#changed();
            }
        }
    }

    stop() {
        this.#run++;
        if (this.calibration) {
            this.calibration = null;
            this.#changed();
        }
        if (!this.#nodes) return;

        const { stream, source, tap, sink } = this.#nodes;
        stream.getTracks().forEach((track) => track.stop());
        tap.port.onmessage = null;
        source.disconnect();
        tap.disconnect();
        sink.disconnect();
        this.#nodes = null;
    }

    // [min, max] of the signal recorded between two times, null where nothing was recorded
    peaks(from, to) {
        const first = Math.max(Math.floor((from * this.sampleRate) / BUCKET), this.newest - this.capacity + 1, 0);
        const last = Math.min(Math.floor((to * this.sampleRate) / BUCKET), this.newest);
        if (last < first) return null;

        let min = 0;
        let max = 0;
        for (let i = first; i <= last; i++) {
            const index = i % this.capacity;
            if (this.min[index] < min) min = this.min[index];
            if (this.max[index] > max) max = this.max[index];
        }
        return [min, max];
    }

    // the click nearest to an onset and how far off it was (s, negative is early); null when none is near
    match(onset) {
        const time = this.toClickTime(onset);
        let best = null;
        for (let i = this.clicks.length - 1; i >= 0; i--) {
            const click = this.clicks[i];
            if (!best || Math.abs(time - click.time) < Math.abs(time - best.time)) best = click;
            if (click.time < time - 1) break;
        }
        if (!best) return null;

        const offset = time - best.time;
        return Math.abs(offset) <= best.interval / 2 ? { click: best, offset } : null;
    }

    // mean and standard deviation (s) of the latest matched onsets
    stats() {
        const head = this.head ?? 0;
        const offsets = [];
        for (let i = this.onsets.length - 1; i >= 0 && offsets.length < STATS_COUNT; i--) {
            if (this.onsets[i] < head - STATS_AGE) break;
            const hit = this.match(this.onsets[i]);
            if (hit) offsets.push(hit.offset);
        }
        if (offsets.length < 2) return null;

        const mean = offsets.reduce((sum, value) => sum + value, 0) / offsets.length;
        const variance = offsets.reduce((sum, value) => sum + (value - mean) ** 2, 0) / offsets.length;
        return { mean, deviation: Math.sqrt(variance), count: offsets.length };
    }

    // Measures the round trip from a scheduled click to it being recorded. Needs speakers, not headphones.
    // Plays the metronome meanwhile, which opens the microphone, and stops it after unless it was playing.
    calibrate() {
        this.message = null;
        // the timeout starts with the first recorded sample
        this.calibration = { hits: [], until: null, stopAfter: !this.#model.isPlaying };
        this.#model.isPlaying = true;
        this.#changed();
    }

    cancelCalibration() {
        this.#finishCalibration(null);
    }

    #finishCalibration(message) {
        const calibration = this.calibration;
        if (!calibration) return;

        this.calibration = null;
        this.message = message;
        this.#changed();
        if (calibration.stopAfter) {
            this.#model.isPlaying = false;
        }
    }

    #reset(sampleRate) {
        this.sampleRate = sampleRate;
        this.capacity = Math.ceil((HISTORY * sampleRate) / BUCKET);
        this.min = new Float32Array(this.capacity);
        this.max = new Float32Array(this.capacity);
        this.newest = -1;
        this.onsets = [];
        this.#average = 0;
        this.#previousLevel = 0;
        this.#lastOnset = -Infinity;
    }

    #receive({ frame, samples }) {
        const firstBucket = Math.floor(frame / BUCKET);

        // a gap (the tab was busy) is stored as silence, so stale data does not show through
        if (this.newest >= 0) {
            for (let i = Math.max(this.newest + 1, firstBucket - this.capacity); i < firstBucket; i++) {
                this.min[i % this.capacity] = this.max[i % this.capacity] = 0;
            }
        }

        for (let start = 0; start < samples.length; start += BUCKET) {
            let min = 0;
            let max = 0;
            for (let i = start; i < start + BUCKET; i++) {
                if (samples[i] < min) min = samples[i];
                if (samples[i] > max) max = samples[i];
            }
            const index = (firstBucket + start / BUCKET) % this.capacity;
            this.min[index] = min;
            this.max[index] = max;
        }
        this.newest = Math.max(this.newest, firstBucket + samples.length / BUCKET - 1);

        this.#detect(frame, samples);
        this.#checkCalibration();
    }

    #detect(frame, samples) {
        const rate = this.sampleRate;
        const follow = BLOCK / (rate * AVERAGE_TIME);
        const subInterval = this.#model.delay / this.#model.subdivisions;
        const refractory = Math.min(REFRACTORY, subInterval * 0.6);

        for (let start = 0; start < samples.length; start += BLOCK) {
            let level = 0;
            for (let i = start; i < start + BLOCK; i++) {
                const value = Math.abs(samples[i]);
                if (value > level) level = value;
            }

            const threshold = Math.max(GATE, this.#average * RATIO);
            const blockTime = (frame + start) / rate;
            if (level > threshold && level > this.#previousLevel && blockTime - this.#lastOnset > refractory) {
                // the onset is the first sample over the threshold
                let i = start;
                while (Math.abs(samples[i]) <= threshold) i++;
                const time = (frame + i) / rate;
                this.#lastOnset = time;
                this.#onset(time);
            }

            this.#average += (level - this.#average) * follow;
            this.#previousLevel = level;
        }
    }

    #onset(time) {
        this.onsets.push(time);
        while (this.onsets.length && this.onsets[0] < time - HISTORY) this.onsets.shift();

        if (this.calibration) {
            // the latest click before the onset; the round trip is always positive
            const click = this.clicks.findLast((click) => click.time <= time);
            const trip = click && time - click.time;
            if (click && trip < Math.min(CALIBRATION_MAX, click.interval * 0.9)) {
                this.calibration.hits.push(trip);
                this.#changed();
            }
        }
    }

    #checkCalibration() {
        const calibration = this.calibration;
        if (!calibration) return;
        calibration.until ??= this.head + CALIBRATION_TIMEOUT;

        if (calibration.hits.length >= CALIBRATION_HITS) {
            const hits = [...calibration.hits].sort((a, b) => a - b);
            const median = hits[hits.length >> 1];
            const quarter = Math.floor(hits.length / 4);
            const spread = hits[hits.length - 1 - quarter] - hits[quarter];

            if (spread <= CALIBRATION_SPREAD) {
                this.#saveLatency(median);
                this.#finishCalibration({ text: `Measured ${Math.round(median * 1000)} ms`, ok: true });
            } else {
                this.#finishCalibration({ text: 'The clicks did not agree, too noisy? Try again', ok: false });
            }
        } else if ((this.head ?? 0) > calibration.until) {
            this.#finishCalibration({ text: 'No clicks heard: turn the volume up, no headphones', ok: false });
        }
    }
}
