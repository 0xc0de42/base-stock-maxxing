import { reportUncaught } from "./src/config/uncaught";

/** Next.js runs this in the browser before the page starts, so a failure while it starts is logged too. */
reportUncaught(window);
