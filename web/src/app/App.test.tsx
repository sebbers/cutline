// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { App } from "./App";

afterEach(cleanup);

describe("App shell", () => {
  it("renders the heading", () => {
    render(<App />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Cutline");
  });

  it("renders a value typed by the generated contract", () => {
    render(<App health={{ status: "ok", database: "ok" }} />);
    expect(screen.getByTestId("health").textContent).toBe("api: ok");
  });
});
