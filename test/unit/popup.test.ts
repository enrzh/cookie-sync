import { expect, test } from "bun:test";

test("popup keeps focused edits during refresh and saves exclusions across reopening", async () => {
  let stored = ["old.test"];
  const saves: string[][] = [];
  let reads = 0;
  const chrome = {
    tabs: { query: async () => [{ url: "about:blank" }] },
    runtime: {
      async sendMessage(message: { do: string; list?: string[] }) {
        if (message.do === "status") reads++;
        else if (message.do === "exclude" && message.list) {
          saves.push([...message.list]);
          stored = [...message.list];
        } else throw new Error("Unexpected popup message");
        return { ok: { configured: true, access: true, count: reads, exclude: [...stored] } };
      },
    },
  };

  const previous = new Map<string, PropertyDescriptor | undefined>();
  async function openPopup(instance: string) {
    let tick!: () => void;
    const elements = new Map<string, ElementStub>();
    const document = {
      activeElement: null as ElementStub | null,
      getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, new ElementStub());
        return elements.get(id)!;
      },
    };
    class ElementStub {
      value = "";
      textContent = "";
      focus() { document.activeElement = this; }
      blur() { document.activeElement = null; }
      click!: () => Promise<void>;
      addEventListener(type: string, handler: Function) {
        if (type === "click") this.click = () => handler({ currentTarget: this });
      }
    }
    const globals = {
      chrome, document, location: { protocol: "chrome-extension:", search: "" },
      setInterval(fn: () => void) { tick = fn; },
    };
    for (const [key, value] of Object.entries(globals)) {
      if (!previous.has(key)) previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    await import(`../../extension/popup.js?${instance}`);
    return { get: document.getElementById, tick };
  }

  try {
    const popup = await openPopup("edit");
    const field = popup.get("exclude");
    expect(field.value).toBe("old.test");
    field.focus();
    field.value = "one.test\ntwo.test";
    popup.tick();
    await Bun.sleep(0); // The interval starts an async status request without returning it.
    expect(popup.get("s-count").textContent).toBe("2");
    expect(field.value).toBe("one.test\ntwo.test");
    expect(saves).toEqual([]);

    await popup.get("save").click();
    expect(saves).toEqual([["one.test", "two.test"]]);
    const reopened = await openPopup("reopen");
    expect(reopened.get("exclude").value).toBe("one.test\ntwo.test");
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
