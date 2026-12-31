import { type Html, html } from "../html";
import { layout, type View } from "./layout";

export const loginPage = (view: View, failed: boolean): Html =>
  layout(
    view,
    view.texts.signIn,
    html`${
        failed &&
        html`<p class="error" role="alert">${view.texts.signInFailed}</p>`
      }
      <form method="post" action="/login">
        <label for="password">${view.texts.password}</label>
        <input
          id="password"
          name="password"
          type="password"
          autocomplete="current-password"
          required
          autofocus
        />
        <button>${view.texts.signIn}</button>
      </form>`,
  );
