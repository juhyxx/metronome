import { Accent } from '../Accent.js';
import { renderInputOptions } from './inputOptions.js';

const { HIGH, MEDIUM, LOW } = Accent.value;

const ACCENT_COLOR = {
    [HIGH]: 'hsl(84, 100%, 59%)',
    [MEDIUM]: 'hsl(63, 100%, 59%)',
    [LOW]: 'hsl(0, 100%, 59%)'
};

// how far off a note may be (ms) and still count as tight / close
const TIGHT = 10;
const CLOSE = 25;
const TIGHT_COLOR = 'hsl(84, 100%, 59%)';
const CLOSE_COLOR = 'hsl(48, 100%, 59%)';
const OFF_COLOR = 'hsl(0, 100%, 62%)';

const offsetColor = (ms) => (Math.abs(ms) <= TIGHT ? TIGHT_COLOR : Math.abs(ms) <= CLOSE ? CLOSE_COLOR : OFF_COLOR);
const signed = (ms) => `${ms > 0 ? '+' : ''}${ms}`;

// One bar of the microphone signal as a timeline that sweeps from left to right over the click grid,
// with every played note marked by how many milliseconds it was early (−) or late (+).
// Takes the `MicScope` and the model through `connect`, draws while `active`.
export class TimingScope extends HTMLElement {
    #scope = null;
    #model = null;
    #frame = 0;
    #canvas = null;
    #fields = {};
    #active = false;

    constructor() {
        super();
        this.addEventListener('click', (event) => {
            if (event.target.closest('.latency')) {
                this.dispatchEvent(new CustomEvent('latency', { bubbles: true }));
            }
        });
        this.addEventListener('change', (event) => {
            if (event.target === this.#fields.input) {
                this.#scope?.setInput(event.target.value);
                event.target.blur(); // gives the keyboard shortcuts back
            }
        });
        // while stopped nothing animates, the held picture is redrawn when the size changes
        new ResizeObserver(() => this.refresh()).observe(this);
    }

    connect(scope, model) {
        this.#scope = scope;
        this.#model = model;
        scope.addEventListener('devices', () => this.#renderDevices());
        scope.addEventListener('change', () => {
            this.#renderDevices(); // the input may have been changed in the latency dialog
            this.refresh();
        });
        scope.refreshDevices();
    }

    // draws the current state once, unless the animation does it anyway
    refresh() {
        if (!this.#active) this.#draw();
    }

    // animates the sweep
    set active(value) {
        this.#active = value;
        cancelAnimationFrame(this.#frame);
        if (value) {
            const loop = () => {
                this.#frame = requestAnimationFrame(loop);
                this.#draw();
            };
            loop();
        }
    }

    connectedCallback() {
        this.innerHTML = `
            <div class="scope-head">
                <h2>Timing</h2>
                <output class="average"></output>
                <output class="deviation"></output>
                <select class="input" title="Input"></select>
                <div class="bar" title="Latency: measure it or set it by hand">
                    <div class="btn latency"></div>
                </div>
            </div>
            <div class="scope-screen"><canvas></canvas></div>`;
        this.#canvas = this.querySelector('canvas');
        for (const name of ['average', 'deviation', 'latency', 'input']) {
            this.#fields[name] = this.querySelector(`.${name}`);
        }
        this.#renderDevices();
    }

    #renderDevices() {
        renderInputOptions(this.#fields.input, this.#scope);
    }

    #text(name, text, color = '') {
        const field = this.#fields[name];
        if (field.textContent !== text) field.textContent = text;
        if (field.style.color !== color) field.style.color = color;
    }

    #renderHead() {
        const scope = this.#scope;
        const stats = scope.stats();

        if (scope.error) {
            this.#text('average', scope.error, OFF_COLOR);
            this.#text('deviation', '');
        } else if (scope.calibration) {
            this.#text('average', 'Listening to the clicks…');
            this.#text('deviation', '');
        } else if (scope.message && !stats) {
            this.#text('average', scope.message.text, scope.message.ok ? '' : OFF_COLOR);
            this.#text('deviation', '');
        } else if (stats) {
            const ms = Math.round(stats.mean * 1000);
            const label = Math.abs(ms) <= 2 ? 'On time' : `${ms < 0 ? 'Early' : 'Late'} ${Math.abs(ms)} ms`;
            this.#text('average', label, offsetColor(ms));
            this.#text('deviation', `±${Math.round(stats.deviation * 1000)} ms`);
        } else {
            this.#text('average', '');
            this.#text('deviation', '');
        }

        const latency = Math.round(scope.totalLatency * 1000);
        // a question mark until measured or set by hand
        this.#text('latency', `Lat ${latency} ms${scope.latency == null ? '?' : ''}`);
        this.#fields.latency.classList.toggle('lit', Boolean(scope.calibration));
    }

    #draw() {
        const scope = this.#scope;
        const model = this.#model;
        if (!scope || !this.#canvas) return;
        this.#renderHead();

        const canvas = this.#canvas;
        const dpr = window.devicePixelRatio || 1;
        const w = Math.round(canvas.clientWidth * dpr);
        const h = Math.round(canvas.clientHeight * dpr);
        if (!w || !h) return;
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
        }
        const c = canvas.getContext('2d');
        c.clearRect(0, 0, w, h);

        const style = getComputedStyle(this);
        const fontSize = parseFloat(style.fontSize) * dpr;
        c.font = `${fontSize}px ${style.fontFamily}`;
        c.textBaseline = 'top';

        const beats = model.beats;
        const delay = model.delay;
        const subdivisions = model.subdivisions;
        const barLength = beats.length * delay;
        const head = scope.head == null ? null : scope.toClickTime(scope.head);
        const start = this.#barStart(head, barLength);
        const x = (time) => ((time - start) / barLength) * w;
        const top = Math.round(fontSize * 1.8); // room for the beat numbers
        const bottom = h - Math.round(fontSize * 2.6); // room for the offsets
        const middle = (top + bottom) / 2;

        // click grid: beats in their accent colour, subdivisions faint
        c.textAlign = 'left';
        for (let beat = 0; beat < beats.length; beat++) {
            for (let sub = 0; sub < subdivisions; sub++) {
                const xx = Math.round(x(start + beat * delay + (sub * delay) / subdivisions));
                if (sub === 0) {
                    const color = ACCENT_COLOR[beats[beat]];
                    c.globalAlpha = color ? 0.55 : 0.25;
                    c.fillStyle = color || 'white';
                    c.fillRect(xx, top, Math.max(1, Math.round(dpr)), bottom - top);
                    c.globalAlpha = color ? 0.9 : 0.4;
                    c.fillText(String(beat + 1), xx + Math.round(3 * dpr), Math.round(fontSize * 0.4));
                } else {
                    c.globalAlpha = 0.12;
                    c.fillStyle = 'white';
                    for (let y = top; y < bottom; y += Math.round(4 * dpr)) c.fillRect(xx, y, dpr, Math.round(2 * dpr));
                }
            }
        }
        c.globalAlpha = 0.1;
        c.fillStyle = 'white';
        c.fillRect(0, Math.round(middle), w, dpr);
        c.globalAlpha = 1;

        if (head == null) {
            this.#hint(c, w, middle, scope.isRunning ? 'Waiting for the microphone…' : 'Start the metronome and play along');
            return;
        }

        // signal: this bar up to the sweep, the previous bar after it, faded
        const latency = scope.totalLatency;
        const step = Math.max(1, Math.round(dpr));
        const columns = [];
        let peak = 0.02; // floor, so room noise is not blown up to full height
        for (let px = 0; px < w; px += step) {
            let from = start + (px / w) * barLength;
            const old = from > head;
            if (old) from -= barLength;
            const range = scope.peaks(from + latency, from + latency + (step / w) * barLength);
            if (range) {
                columns.push({ px, old, range });
                peak = Math.max(peak, -range[0], range[1]);
            }
        }
        // square root scale: quiet notes stay visible next to loud ones
        const level = (value) => Math.sign(value) * Math.sqrt(Math.abs(value) / peak) * (bottom - top) * 0.48;
        for (const old of [true, false]) {
            c.fillStyle = old ? 'rgba(255, 255, 255, 0.22)' : 'rgba(255, 255, 255, 0.75)';
            for (const { px, range } of columns.filter((column) => column.old === old)) {
                const y0 = Math.round(middle - level(range[1]));
                const y1 = Math.round(middle - level(range[0]));
                c.fillRect(px, y0, step, Math.max(step, y1 - y0));
            }
        }

        // the sweep
        const headX = Math.round(x(head));
        c.fillStyle = 'rgba(255, 255, 255, 0.5)';
        c.fillRect(headX, 0, Math.max(1, Math.round(dpr)), h);

        // played notes, joined to their click by a bar along the bottom
        c.textAlign = 'center';
        c.textBaseline = 'bottom';
        for (const onset of scope.onsets) {
            let time = scope.toClickTime(onset);
            if (time > head || time < head - barLength) continue;
            const old = time < start;
            if (old) time += barLength;

            const hit = scope.match(onset);
            const xx = Math.round(x(time));
            c.globalAlpha = old ? 0.35 : 1;
            if (!hit) {
                c.fillStyle = 'rgba(255, 255, 255, 0.6)';
                c.fillRect(xx, top, Math.round(2 * dpr), bottom - top);
                continue;
            }

            const ms = Math.round(hit.offset * 1000);
            const color = offsetColor(ms);
            const clickX = Math.round(x(hit.click.time + (old ? barLength : 0)));
            c.fillStyle = color;
            c.shadowColor = color;
            c.shadowBlur = old ? 0 : 8 * dpr;
            c.fillRect(xx - Math.round(dpr), top, Math.round(2 * dpr), bottom - top);
            c.fillRect(Math.min(xx, clickX), bottom + Math.round(2 * dpr), Math.max(Math.abs(xx - clickX), dpr), Math.round(3 * dpr));
            c.shadowBlur = 0;
            const label = signed(ms);
            const half = c.measureText(label).width / 2 + 2 * dpr;
            c.fillText(label, Math.min(Math.max(xx, half), w - half), h - Math.round(fontSize * 0.3));
        }
        c.globalAlpha = 1;

        if (!model.isPlaying && !scope.onsets.some((onset) => scope.toClickTime(onset) > head - barLength)) {
            this.#hint(c, w, middle, 'Start the metronome and play along');
        }
    }

    // Start of the bar the sweep is in: the latest scheduled downbeat, continued in whole bars once
    // the metronome stops. Without any clicks the grid simply runs on its own.
    #barStart(head, barLength) {
        const now = head ?? 0;
        const downbeat = this.#scope.clicks.findLast(
            (click) => click.beat === 0 && click.subBeat === 0 && click.time <= now
        );
        const anchor = downbeat ? downbeat.time : 0;
        return anchor + Math.floor((now - anchor) / barLength) * barLength;
    }

    #hint(c, w, y, text) {
        if (!text) return;
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.fillStyle = 'rgba(255, 255, 255, 0.45)';
        c.fillText(text.toUpperCase(), w / 2, y);
    }
}
