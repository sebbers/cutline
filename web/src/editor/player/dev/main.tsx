/** Entry point of the dev-only player harness (./harness.html). */
import "../../../styles";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { PlayerHarness } from "./PlayerHarness";

const root = document.getElementById("root");
if (root === null) throw new Error("missing #root element");
if (!import.meta.env.DEV) throw new Error("The player harness is for the dev server only.");

createRoot(root).render(
  <StrictMode>
    <PlayerHarness />
  </StrictMode>,
);
