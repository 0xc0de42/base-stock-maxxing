"use strict";
// Node's event stream keeps test names independent of human reporter formatting.
module.exports = async function* inventory(
  source: AsyncIterable<{
    type: string;
    data: {
      name: string;
      file?: string;
      nesting: number;
      skip?: boolean | string;
      todo?: boolean | string;
    };
  }>,
) {
  for await (const event of source) {
    if (event.type === "test:pass" || event.type === "test:fail") {
      const { name, file, nesting, skip, todo } = event.data;
      yield JSON.stringify({
        name,
        file,
        nesting,
        skip: Boolean(skip),
        todo: Boolean(todo),
        failed: event.type === "test:fail",
      }) + "\n";
    }
  }
};
