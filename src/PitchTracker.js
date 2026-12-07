// Finds note changes that come without a new attack: hammer-ons, pull-offs, slides and legato,
// where the loudness hardly moves but the pitch does.
//
// The pitch is estimated every HOP with YIN on a downsampled copy of the signal. A change is a new
// pitch that holds for two analyses. Its moment is then found to the sample: before the change the
// signal repeats with the old period, after it with the new one, and the change is the split point
// where "repeats with the old period" gives way to "repeats with the new period".

const TARGET_RATE = 24000; // Hz, plenty for the fundamentals of an instrument
const WINDOW = 1024; // samples at the reduced rate, about 43 ms
const HOP = 256; // about 11 ms between analyses
const RING = 8192; // samples of history at the reduced rate

const MIN_FREQ = 60;
const MAX_FREQ = 1500;
const YIN_THRESHOLD = 0.2; // lower is stricter
const GATE = 0.005; // RMS, quieter windows count as silence

const CHANGE = 0.7; // semitones from the held note that make a new note
const AGREE = 0.5; // semitones the two analyses of a new note may differ by
const SILENT_FRAMES = 3; // analyses of silence that end the held note
const MIN_GAP = 0.04; // s between two changes

const midiOf = (frequency) => 12 * Math.log2(frequency / 440) + 69;

// YIN fundamental-frequency estimator (de Cheveigné & Kawahara, 2002), as in ../tuneup.
function createYin(sampleRate, bufferSize) {
    const half = bufferSize >> 1;
    const tauMin = Math.max(2, Math.floor(sampleRate / MAX_FREQ));
    const tauMax = Math.min(half - 2, Math.ceil(sampleRate / MIN_FREQ));
    const d = new Float32Array(tauMax + 2);

    return function detect(buffer) {
        for (let tau = 1; tau <= tauMax + 1; tau++) {
            let sum = 0;
            for (let i = 0; i < half; i++) {
                const delta = buffer[i] - buffer[i + tau];
                sum += delta * delta;
            }
            d[tau] = sum;
        }

        // cumulative mean normalised difference
        d[0] = 1;
        let running = 0;
        for (let tau = 1; tau <= tauMax + 1; tau++) {
            running += d[tau];
            d[tau] = running > 0 ? (d[tau] * tau) / running : 1;
        }

        // first dip under the threshold, then down to its local minimum
        let tau = -1;
        for (let t = tauMin; t <= tauMax; t++) {
            if (d[t] < YIN_THRESHOLD) {
                while (t + 1 <= tauMax && d[t + 1] < d[t]) t++;
                tau = t;
                break;
            }
        }
        if (tau < 0) return null;

        // parabolic interpolation for sub-sample accuracy
        const s0 = d[tau - 1];
        const s1 = d[tau];
        const s2 = d[tau + 1];
        const denom = s0 + s2 - 2 * s1;
        const shift = denom !== 0 ? Math.max(-1, Math.min(1, (s0 - s2) / (2 * denom))) : 0;
        return sampleRate / (tau + shift);
    };
}

export class PitchTracker {
    #factor; // input samples per reduced sample
    #rate; // reduced sample rate
    #onChange;
    #yin;
    #ring = new Float32Array(RING);
    #window = new Float32Array(WINDOW);
    #next = -1; // reduced index one past the newest sample
    #analyseAt = 0; // reduced index at which the next analysis window ends

    #held = null; // midi pitch of the note being held, null in silence
    #candidate = null; // { midi, end } a new pitch seen once
    #silent = 0;
    #lastChange = -Infinity;

    // `onChange(frame)` gets the input frame at which the pitch changed
    constructor(sampleRate, onChange) {
        this.#factor = Math.max(1, Math.round(sampleRate / TARGET_RATE));
        this.#rate = sampleRate / this.#factor;
        this.#onChange = onChange;
        this.#yin = createYin(this.#rate, WINDOW);
    }

    // after silence or a gap the next pitch is a new note, not a change
    #forget() {
        this.#held = null;
        this.#candidate = null;
    }

    // `samples` start at input `frame`; batches follow each other, a gap starts afresh
    push(frame, samples) {
        const factor = this.#factor;
        const first = Math.floor(frame / factor);
        if (first !== this.#next) {
            this.#forget();
            this.#analyseAt = first + WINDOW;
        }

        // average `factor` samples into one: downsampling with a little low pass
        for (let i = 0, index = first; i + factor <= samples.length; i += factor, index++) {
            let sum = 0;
            for (let j = 0; j < factor; j++) sum += samples[i + j];
            this.#ring[index % RING] = sum / factor;
        }
        this.#next = first + Math.floor(samples.length / factor);

        while (this.#analyseAt <= this.#next) {
            this.#analyse(this.#analyseAt);
            this.#analyseAt += HOP;
        }
    }

    #copy(target, start, length) {
        for (let i = 0; i < length; i++) target[i] = this.#ring[(start + i) % RING];
        return target;
    }

    #analyse(end) {
        const buffer = this.#copy(this.#window, end - WINDOW, WINDOW);
        let energy = 0;
        for (let i = 0; i < WINDOW; i++) energy += buffer[i] * buffer[i];

        if (Math.sqrt(energy / WINDOW) < GATE) {
            if (++this.#silent >= SILENT_FRAMES) this.#forget();
            this.#candidate = null;
            return;
        }
        this.#silent = 0;

        const frequency = this.#yin(buffer);
        if (!frequency) {
            this.#candidate = null; // noise or a chord: nothing to follow
            return;
        }

        const midi = midiOf(frequency);
        if (this.#held === null) {
            this.#held = midi;
            return;
        }

        const step = midi - this.#held;
        // octave jumps are almost always the estimator slipping, not the player
        if (Math.abs(step) < CHANGE || Math.abs(Math.abs(step) - 12) < AGREE) {
            this.#candidate = null;
            return;
        }

        const candidate = this.#candidate;
        if (!candidate || Math.abs(candidate.midi - midi) > AGREE) {
            this.#candidate = { midi, end };
            return;
        }

        // confirmed: the new pitch held for two analyses
        const from = this.#held;
        this.#held = midi;
        this.#candidate = null;
        const at = this.#locate(from, midi, candidate.end);
        if (at !== null && (at - this.#lastChange) / this.#rate > MIN_GAP) {
            this.#lastChange = at;
            this.#onChange(at * this.#factor + (this.#factor - 1) / 2);
        }
    }

    // Reduced index of the change from one pitch to the other. It lies in the span the analysis that
    // first saw the new pitch looked at, or the hop before it.
    #locate(fromMidi, toMidi, firstEnd) {
        const periodFrom = this.#rate / (440 * 2 ** ((fromMidi - 69) / 12));
        const periodTo = this.#rate / (440 * 2 ** ((toMidi - 69) / 12));
        const lagFrom = Math.round(periodFrom);
        const lagTo = Math.round(periodTo);
        const lag = Math.max(lagFrom, lagTo);

        const start = Math.max(firstEnd - WINDOW - HOP, this.#next - RING + lag);
        const end = firstEnd;
        const length = end - start;
        if (length <= lag * 2) return null;

        const x = this.#copy(new Float32Array(length), start, length);
        // cost of a split at s: mismatch with the old period before s plus with the new period after it
        const before = new Float64Array(length + 1);
        const after = new Float64Array(length + 1);
        for (let t = lag; t < length; t++) {
            const a = x[t] - x[t - lagFrom];
            before[t + 1] = before[t] + a * a;
        }
        for (let t = length - 1; t >= lag; t--) {
            const b = x[t] - x[t - lagTo];
            after[t] = after[t + 1] + b * b;
        }

        let best = lag;
        let bestCost = Infinity;
        for (let s = lag; s <= length; s++) {
            const cost = before[s] + after[s];
            if (cost < bestCost) {
                bestCost = cost;
                best = s;
            }
        }
        // the periods only tell apart over a whole cycle of the new one, the split lands mid cycle
        return start + best - periodTo / 2;
    }
}
