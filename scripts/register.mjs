// Plain-JavaScript bootstrap: Node must register TypeScript before loading .cts/.mts.
import 'tsx';
const flag = `--import=${import.meta.url}`;
const options = process.env.NODE_OPTIONS || '';
if (!options.split(/\s+/).includes(flag)) process.env.NODE_OPTIONS = `${options} ${flag}`.trim();
