// Runs on the audio thread: forwards the microphone samples in batches, each stamped with the
// context frame of its first sample, so they can be lined up with the scheduled clicks exactly.
const BATCH = 1024; // frames, a multiple of the 128 frame render quantum

class ScopeTap extends AudioWorkletProcessor {
    #batch = new Float32Array(BATCH);
    #filled = 0;
    #frame = 0;
    #silence = new Float32Array(128);

    process(inputs) {
        // a quantum without input still counts as silence, so the frames of a batch stay contiguous
        const samples = inputs[0]?.[0] ?? this.#silence;

        if (this.#filled === 0) {
            this.#frame = currentFrame;
        }
        this.#batch.set(samples.subarray(0, BATCH - this.#filled), this.#filled);
        this.#filled += samples.length;

        if (this.#filled >= BATCH) {
            this.port.postMessage({ frame: this.#frame, samples: this.#batch }, [this.#batch.buffer]);
            this.#batch = new Float32Array(BATCH);
            this.#filled = 0;
        }
        return true;
    }
}

registerProcessor('scope-tap', ScopeTap);
