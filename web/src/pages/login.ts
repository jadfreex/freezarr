import { type Html, html } from "../html";
import { texts } from "../texts";
import { layout } from "./layout";

export const loginPage = (failed: boolean): Html =>
  layout(
    texts.signIn,
    html`${failed && html`<p class="error" role="alert">${texts.signInFailed}</p>`}
      <form method="post" action="/login">
        <label for="password">${texts.password}</label>
        <input
          id="password"
          name="password"
          type="password"
          autocomplete="current-password"
          required
          autofocus
        />
        <button>${texts.signIn}</button>
      </form>`,
  );
