import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import StudioProjectPicker from "./StudioProjectPicker";

const { getToken } = vi.hoisted(() => ({ getToken: vi.fn().mockResolvedValue("test-token") }));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => ({ getToken }),
}));

const projectsPayload = {
  projects: [
    { id: "p1", name: "Alpha", sourceType: "litt-managed" },
    { id: "p2", name: "Beta", sourceType: "litt-managed" },
  ],
  legacyOnly: [{ id: "legacy-1", name: "Oldie", sourceType: "litt-managed" }],
};

function mockListFetch() {
  const fetchMock = vi.spyOn(globalThis, "fetch");
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(projectsPayload), { status: 200 }),
  );
  return fetchMock;
}

async function openPicker(props?: {
  onSelect?: (id: string) => void;
  onDeleteProject?: (id: string) => void;
}) {
  const onSelect = props?.onSelect ?? vi.fn();
  const onDeleteProject = props?.onDeleteProject ?? vi.fn();
  render(
    <StudioProjectPicker
      projectId="p1"
      projectName="Alpha"
      onSelect={onSelect}
      onCreateProject={vi.fn()}
      onDeleteProject={onDeleteProject}
    />,
  );
  fireEvent.click(screen.getByTitle("Switch active project"));
  // The dropdown lists every project once the list fetch resolves.
  await waitFor(() => expect(screen.getByText("Oldie")).toBeTruthy());
  return { onSelect, onDeleteProject };
}

describe("StudioProjectPicker no-project label (Duet 2026-12-17)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  // The no-project state used to render an empty box with only the
  // folder icon: the display-name resolver returns "" (not null) when
  // nothing is selected, so the picker's ?? fallback never fired.
  // Blank names — and null — must read "Select project".
  it.each([
    ["an empty string", ""],
    ["whitespace only", "   "],
    ["null", null],
  ])("shows 'Select project' when the project name is %s", (_label, name) => {
    render(
      <StudioProjectPicker
        projectId={null}
        projectName={name}
        onSelect={vi.fn()}
        onCreateProject={vi.fn()}
      />,
    );
    expect(screen.getByText("Select project")).toBeTruthy();
  });

  it("still shows the real project name when one is selected", () => {
    render(
      <StudioProjectPicker
        projectId="p1"
        projectName="Alpha"
        onSelect={vi.fn()}
        onCreateProject={vi.fn()}
      />,
    );
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.queryByText("Select project")).toBeNull();
  });
});

describe("StudioProjectPicker project deletion", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("offers delete only for canonical projects, not legacy ones", async () => {
    mockListFetch();
    await openPicker();

    expect(screen.getByLabelText("Delete project Alpha")).toBeTruthy();
    expect(screen.getByLabelText("Delete project Beta")).toBeTruthy();
    expect(screen.queryByLabelText("Delete project Oldie")).toBeNull();
  });

  it("asks for confirmation and does not call DELETE until confirmed", async () => {
    const fetchMock = mockListFetch();
    await openPicker();

    fireEvent.click(screen.getByLabelText("Delete project Alpha"));

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText(/permanently deletes/i)).toBeTruthy();
    // No DELETE issued yet — the confirm step is a real gate.
    expect(
      fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "DELETE"),
    ).toBe(false);

    // Cancelling leaves everything untouched.
    fireEvent.click(within(dialog).getByText("Cancel"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByLabelText("Delete project Alpha")).toBeTruthy();
  });

  it("removes the project and notifies the parent only after the server confirms", async () => {
    const fetchMock = mockListFetch();
    const { onDeleteProject } = await openPicker();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }));

    fireEvent.click(screen.getByLabelText("Delete project Alpha"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("Delete project"));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            url === "/api/studio-projects/p1" &&
            (init as RequestInit | undefined)?.method === "DELETE",
        ),
      ).toBe(true);
    });
    await waitFor(() => expect(screen.queryByLabelText("Delete project Alpha")).toBeNull());
    expect(onDeleteProject).toHaveBeenCalledWith("p1");
    // The untouched project is still listed.
    expect(screen.getByLabelText("Delete project Beta")).toBeTruthy();
  });

  it("keeps the project and surfaces the error when the server rejects the delete", async () => {
    const fetchMock = mockListFetch();
    const { onDeleteProject } = await openPicker();

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Project not found" }), { status: 404 }),
    );

    fireEvent.click(screen.getByLabelText("Delete project Alpha"));
    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByText("Delete project"));

    // The failure is reported in the confirm panel — the project is NOT
    // removed, and the parent is NOT told a deletion happened.
    await waitFor(() => expect(within(dialog).getByText("Project not found")).toBeTruthy());
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(onDeleteProject).not.toHaveBeenCalled();
    // Cancelling after the failure returns to the intact project row.
    fireEvent.click(within(dialog).getByText("Cancel"));
    expect(screen.getByLabelText("Delete project Alpha")).toBeTruthy();
  });
});

describe("StudioProjectPicker New project affordance", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("fires onCreateProject and closes the menu", async () => {
    mockListFetch();
    const onCreateProject = vi.fn();
    render(
      <StudioProjectPicker
        projectId="p1"
        projectName="Alpha"
        onSelect={vi.fn()}
        onCreateProject={onCreateProject}
      />,
    );
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByText("Beta")).toBeTruthy());

    fireEvent.click(screen.getByText("New project"));
    expect(onCreateProject).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("project-picker-menu")).toBeNull();
  });

  it("stays reachable while the project list is still loading", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
    render(
      <StudioProjectPicker
        projectId="p1"
        projectName="Alpha"
        onSelect={vi.fn()}
        onCreateProject={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByText("Loading projects…")).toBeTruthy());
    // The create affordance must not be gated on list-load success.
    expect(screen.getByText("New project")).toBeTruthy();
  });

  it("stays reachable when the project list fails to load", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    render(
      <StudioProjectPicker
        projectId="p1"
        projectName="Alpha"
        onSelect={vi.fn()}
        onCreateProject={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByText("network down")).toBeTruthy());
    expect(screen.getByText("New project")).toBeTruthy();
  });

  it("keeps the menu open when scrolling inside it (long project lists)", async () => {
    // 12 projects overflow the 320px menu — the user must scroll inside
    // the list to reach "New project". A capture-phase scroll listener on
    // window must not treat that inner scroll as an "outside scroll".
    const manyProjects = {
      projects: Array.from({ length: 12 }, (_, i) => ({
        id: `p${i}`,
        name: `Project ${i}`,
        sourceType: "litt-managed",
      })),
      legacyOnly: [],
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(manyProjects), { status: 200 }),
    );
    render(
      <StudioProjectPicker
        projectId="p0"
        projectName="Project 0"
        onSelect={vi.fn()}
        onCreateProject={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByText("Project 11")).toBeTruthy());

    fireEvent.scroll(screen.getByTestId("project-picker-menu"));
    expect(screen.getByTestId("project-picker-menu")).toBeTruthy();
    expect(screen.getByText("New project")).toBeTruthy();
  });

  it("still closes the menu on an outside scroll", async () => {
    mockListFetch();
    render(
      <StudioProjectPicker
        projectId="p1"
        projectName="Alpha"
        onSelect={vi.fn()}
        onCreateProject={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByText("Beta")).toBeTruthy());

    fireEvent.scroll(document);
    expect(screen.queryByTestId("project-picker-menu")).toBeNull();
  });
});

describe("StudioProjectPicker dropdown placement (mobile regression)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("renders the open menu as a fixed portal on document.body, not inside the scrollable header", async () => {
    mockListFetch();
    // Simulate the studio header: overflow-x: auto on mobile clips any
    // absolutely-positioned dropdown inside it (the reported bug).
    const { container } = render(
      <div style={{ overflowX: "auto", overflowY: "hidden", height: 52 }}>
        <StudioProjectPicker
          projectId="p1"
          projectName="Golden Acceptance — Ember Roast"
          onSelect={vi.fn()}
          onCreateProject={vi.fn()}
          onDeleteProject={vi.fn()}
        />
      </div>,
    );
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByText("Beta")).toBeTruthy());

    const menu = screen.getByTestId("project-picker-menu");
    // Fixed positioning escapes the overflow-x: auto clipping ancestor…
    expect(menu.className).toMatch(/fixed/);
    // …and the portal mounts it on document.body, outside the header.
    expect(menu.parentElement).toBe(document.body);
    expect(container.querySelector('[data-testid="project-picker-menu"]')).toBeNull();
  });

  it("closes the menu on Escape", async () => {
    mockListFetch();
    render(
      <StudioProjectPicker
        projectId="p1"
        projectName="Golden Acceptance — Ember Roast"
        onSelect={vi.fn()}
        onCreateProject={vi.fn()}
        onDeleteProject={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByTestId("project-picker-menu")).toBeTruthy());

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("project-picker-menu")).toBeNull());
  });
});

describe("StudioProjectPicker project search", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("filters canonical and legacy rows by name substring, case-insensitively", async () => {
    mockListFetch();
    await openPicker();

    const menu = screen.getByTestId("project-picker-menu");
    fireEvent.change(within(menu).getByLabelText("Search projects"), {
      target: { value: "ALP" },
    });

    expect(within(menu).getByText("Alpha")).toBeTruthy();
    expect(within(menu).queryByText("Beta")).toBeNull();
    expect(within(menu).queryByText("Oldie")).toBeNull();
  });

  it("matches legacy-only projects too", async () => {
    mockListFetch();
    await openPicker();

    const menu = screen.getByTestId("project-picker-menu");
    fireEvent.change(within(menu).getByLabelText("Search projects"), {
      target: { value: "old" },
    });

    expect(within(menu).getByText("Oldie")).toBeTruthy();
    expect(within(menu).queryByText("Alpha")).toBeNull();
    expect(within(menu).queryByText("Beta")).toBeNull();
  });

  it("shows a no-match row when nothing fits the query", async () => {
    mockListFetch();
    await openPicker();

    const menu = screen.getByTestId("project-picker-menu");
    fireEvent.change(within(menu).getByLabelText("Search projects"), {
      target: { value: "zzz" },
    });

    expect(within(menu).getByText(/No projects match/)).toBeTruthy();
    expect(within(menu).queryByText("Alpha")).toBeNull();
    expect(within(menu).queryByText("Beta")).toBeNull();
    expect(within(menu).queryByText("Oldie")).toBeNull();
  });

  it("restores every row when the query is cleared", async () => {
    mockListFetch();
    await openPicker();

    const menu = screen.getByTestId("project-picker-menu");
    const input = within(menu).getByLabelText("Search projects");
    fireEvent.change(input, { target: { value: "alp" } });
    expect(within(menu).queryByText("Beta")).toBeNull();

    fireEvent.change(input, { target: { value: "" } });
    expect(within(menu).getByText("Alpha")).toBeTruthy();
    expect(within(menu).getByText("Beta")).toBeTruthy();
    expect(within(menu).getByText("Oldie")).toBeTruthy();
  });

  it("selects a filtered row through the same onSelect path", async () => {
    mockListFetch();
    const { onSelect } = await openPicker();

    const menu = screen.getByTestId("project-picker-menu");
    fireEvent.change(within(menu).getByLabelText("Search projects"), {
      target: { value: "bet" },
    });
    fireEvent.click(within(menu).getByText("Beta"));

    expect(onSelect).toHaveBeenCalledWith("p2");
  });
});

describe("StudioProjectPicker refetch on open", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("shows a project created mid-session when the picker is reopened", async () => {
    const fetchMock = mockListFetch();
    await openPicker();

    // Close the picker, then the server-side list gains a project (as it
    // does when a project is created in the same Studio session).
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("project-picker-menu")).toBeNull());
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          projects: [
            ...projectsPayload.projects,
            { id: "p3", name: "Staging Coffee Stand Dec 3", sourceType: "litt-managed" },
          ],
          legacyOnly: projectsPayload.legacyOnly,
        }),
        { status: 200 },
      ),
    );

    // Reopening must refetch — the new project is listed…
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByText("Staging Coffee Stand Dec 3")).toBeTruthy());
    expect(
      fetchMock.mock.calls.filter(([url]) => url === "/api/studio-projects").length,
    ).toBeGreaterThanOrEqual(2);

    // …and findable through the picker's search.
    const menu = screen.getByTestId("project-picker-menu");
    fireEvent.change(within(menu).getByLabelText("Search projects"), {
      target: { value: "coffee" },
    });
    expect(within(menu).getByText("Staging Coffee Stand Dec 3")).toBeTruthy();
    expect(within(menu).queryByText("Alpha")).toBeNull();
  });
});

describe("StudioProjectPicker stacking above the mobile chat sheet (FR-062)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  it("renders the menu and its dismiss layer above the LiTT chat sheet (z-[10021])", async () => {
    mockListFetch();
    await openPicker();

    // The chat sheet on mobile is a fixed full-viewport dialog at
    // z-[10021]. At z-[200] the portaled menu rendered underneath it —
    // the listbox was in the DOM (and keyboard-openable) but invisible
    // and untappable on phones. The menu must out-stack the sheet.
    const menu = screen.getByTestId("project-picker-menu");
    expect(menu.classList.contains("z-[10030]")).toBe(true);

    // Same for the outside-click dismiss layer: below the sheet it
    // could never receive the tap that closes the menu.
    const dismiss = screen.getByLabelText("Close project list");
    expect(dismiss.classList.contains("z-[10025]")).toBe(true);
  });

  it("still selects a project from the open menu", async () => {
    mockListFetch();
    const { onSelect } = await openPicker();

    fireEvent.click(screen.getByText("Beta"));
    expect(onSelect).toHaveBeenCalledWith("p2");
    expect(screen.queryByTestId("project-picker-menu")).toBeNull();
  });
});

describe("StudioProjectPicker protected home project", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    cleanup();
  });

  async function openPickerWithHomeProject() {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          projects: [
            {
              id: "home-1",
              name: "LiTT Home",
              sourceType: "github",
              githubFullName: "LabsConnected/litlabs-website",
            },
            { id: "p1", name: "Alpha", sourceType: "litt-managed" },
          ],
          legacyOnly: [],
        }),
        { status: 200 },
      ),
    );
    render(
      <StudioProjectPicker
        projectId="p1"
        projectName="Alpha"
        onSelect={vi.fn()}
        onCreateProject={vi.fn()}
        onDeleteProject={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle("Switch active project"));
    await waitFor(() => expect(screen.getByText("LiTT Home")).toBeTruthy());
    return fetchMock;
  }

  it("shows the protected label instead of a delete button for the home project", async () => {
    await openPickerWithHomeProject();

    expect(screen.getByText("Home project · Protected")).toBeTruthy();
    expect(screen.queryByLabelText("Delete project LiTT Home")).toBeNull();
  });

  it("still offers delete for a normal project in the same list", async () => {
    await openPickerWithHomeProject();

    expect(screen.getByLabelText("Delete project Alpha")).toBeTruthy();
  });
});
