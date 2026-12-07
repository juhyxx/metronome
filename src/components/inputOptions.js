// Fills a <select> with the audio inputs of a MicScope and selects the current one.
export function renderInputOptions(select, scope) {
    if (!select || !scope) return;

    select.replaceChildren(
        new Option('Default input', ''),
        ...scope.devices.map(({ id, label }) => new Option(label, id))
    );
    select.value = scope.devices.some(({ id }) => id === scope.input) ? scope.input : '';
}
