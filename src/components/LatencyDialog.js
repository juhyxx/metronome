import { CALIBRATION_HITS } from '../Scope.js';
import { renderInputOptions } from './inputOptions.js';

const ms = (seconds) => Math.round(seconds * 1000);

// Explains the latency of the scope and sets it: measured through the microphone, or by hand.
// Takes the `MicScope` through `connect`, shown by `open`.
export class LatencyDialog extends HTMLElement {
    #scope = null;
    #dialog = null;
    #fields = {};

    constructor() {
        super();
        this.addEventListener('change', (event) => {
            if (event.target === this.#fields.input) {
                this.#scope?.setInput(event.target.value);
            }
        });
        this.addEventListener('click', (event) => {
            const scope = this.#scope;
            const button = event.target.closest('[data-action]');
            if (!button || !scope) return;

            const action = button.dataset.action;
            if (action === 'measure') {
                scope.calibration ? scope.cancelCalibration() : scope.calibrate();
            } else if (action === 'reset') {
                scope.setLatency(null);
            } else if (action === 'close') {
                this.#close();
            } else {
                scope.setLatency((ms(scope.totalLatency) + Number(action)) / 1000);
            }
        });
    }

    connect(scope) {
        this.#scope = scope;
        scope.addEventListener('change', () => this.#render());
        scope.addEventListener('devices', () => this.#render());
    }

    open() {
        this.#render();
        this.#dialog.showModal();
        this.#dialog.focus(); // not the input list, its focus ring would stand out right away
    }

    connectedCallback() {
        this.innerHTML = `
            <dialog aria-labelledby="latency-title" tabindex="-1">
                <h2 id="latency-title">Latency</h2>
                <p>
                    The time from a click to the microphone hearing it: the delay of the speakers plus the delay
                    of the input. It is taken off every note, so the scope shows when you really played.
                </p>

                <section>
                    <h3>Measure</h3>
                    <label class="input-row">
                        <span>Microphone</span>
                        <select class="input"></select>
                    </label>
                    <ol>
                        <li>Unplug the headphones, the click has to come out of the speakers</li>
                        <li>Turn the volume up, keep the microphone near the speaker and the room quiet</li>
                        <li>Press measure and do not play: the microphone above listens to ${CALIBRATION_HITS} clicks</li>
                    </ol>
                    <div class="measure-row">
                        <div class="bar"><div class="btn" data-action="measure"></div></div>
                        <div class="hits">${'<i></i>'.repeat(CALIBRATION_HITS)}</div>
                    </div>
                    <output class="status"></output>
                </section>

                <section>
                    <h3>Set by hand</h3>
                    <p>Play along with headphones: when all notes show late by the same amount, add it here.</p>
                    <div class="manual-row">
                        <div class="bar">
                            <div class="btn" data-action="-10">−10</div>
                            <div class="btn" data-action="-1">−1</div>
                        </div>
                        <div class="lcd"><output class="value"></output><small>ms</small></div>
                        <div class="bar">
                            <div class="btn" data-action="1">+1</div>
                            <div class="btn" data-action="10">+10</div>
                        </div>
                    </div>
                    <div class="source"></div>
                </section>

                <div class="dialog-buttons">
                    <div class="bar"><div class="btn" data-action="reset">Reset</div></div>
                    <div class="bar"><div class="btn" data-action="close">Close</div></div>
                </div>
            </dialog>`;
        this.#dialog = this.querySelector('dialog');
        for (const name of ['input', 'status', 'value', 'source']) {
            this.#fields[name] = this.querySelector(`.${name}`);
        }
        this.#fields.measure = this.querySelector('[data-action="measure"]');
        this.#fields.reset = this.querySelector('[data-action="reset"]');
        this.#fields.hits = [...this.querySelectorAll('.hits i')];
        // Escape closes the dialog natively, a running measurement stops with it
        this.#dialog.addEventListener('close', () => this.#scope?.cancelCalibration());
    }

    #close() {
        this.#dialog.close();
    }

    #render() {
        const scope = this.#scope;
        if (!scope || !this.#dialog) return;

        renderInputOptions(this.#fields.input, scope);

        const calibration = scope.calibration;
        // all lit after a successful measurement
        const hits = calibration ? calibration.hits.length : scope.message?.ok ? CALIBRATION_HITS : 0;
        this.#fields.measure.textContent = calibration ? 'Cancel' : 'Measure';
        this.#fields.measure.classList.toggle('lit', Boolean(calibration));
        this.#fields.hits.forEach((led, index) => led.classList.toggle('on', index < hits));

        const status = this.#fields.status;
        if (scope.error) {
            status.textContent = scope.error;
        } else if (calibration) {
            status.textContent = hits ? `Heard ${hits} of ${CALIBRATION_HITS} clicks` : 'Listening…';
        } else {
            status.textContent = scope.message?.text ?? '';
        }
        status.classList.toggle('error', Boolean(scope.error) || scope.message?.ok === false);

        this.#fields.value.textContent = ms(scope.totalLatency);
        if (scope.latency != null) {
            this.#fields.source.textContent = "Saved for this microphone. Reset goes back to the browser's estimate";
        } else if (scope.estimate) {
            this.#fields.source.textContent = `Not measured yet, using the browser's estimate of ${ms(scope.estimate)} ms`;
        } else {
            this.#fields.source.textContent = 'Not measured yet. The browser estimates it once the microphone runs';
        }
        this.#fields.reset.classList.toggle('disabled', scope.latency == null);
    }
}
