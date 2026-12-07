import { BeatItem } from './components/BeatItem.js';
import { BeatMonitor } from './components/BeatMonitor.js';
import { BeatSelector } from './components/BeatSelector.js';
import { LatencyDialog } from './components/LatencyDialog.js';
import { MemManager } from './components/MemManager.js';
import { SoundSelector } from './components/SoundSelector.js';
import { SubdivisionsSelector } from './components/SubdivisionsSelector.js';
import { TempoSelector } from './components/TempoSelector.js';
import { TimingScope } from './components/TimingScope.js';
import { VolumeSelector } from './components/VolumeSelector.js';
import { Controller } from './Controller.js';
import { Model } from './Model.js';
import { MicScope } from './Scope.js';
import { WaveSound } from './Sound.js';

customElements.define('beat-item', BeatItem);
customElements.define('beat-monitor', BeatMonitor);
customElements.define('beat-selector', BeatSelector);
customElements.define('latency-dialog', LatencyDialog);
customElements.define('mem-manager', MemManager);
customElements.define('sound-selector', SoundSelector);
customElements.define('subdivisions-selector', SubdivisionsSelector);
customElements.define('tempo-selector', TempoSelector);
customElements.define('timing-scope', TimingScope);
customElements.define('volume-selector', VolumeSelector);

// module scripts run once the document is parsed, so all elements are in place
const model = new Model();
const sound = new WaveSound(model);
new Controller(model, new MicScope(sound, model)); // eslint-disable-line no-new
model.restore();
