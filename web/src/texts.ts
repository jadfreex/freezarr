// Every text that the interface shows.

export const texts = {
  appName: "freezarr",
  signIn: "Sign in",
  signOut: "Sign out",
  password: "Password",
  // The same words whatever was wrong, also while waiting.
  signInFailed:
    "Could not sign in. After several failures, wait a few minutes.",
  library: "Library",
  libraryEmpty: "There is nothing to show here yet.",
  forbidden: "Not allowed",
  forbiddenWhy:
    "The page was open too long, or the request did not come from freezarr.",
  notFound: "Page not found",
  tooLarge: "Too much was sent",
  broken: "Something went wrong",
  toStart: "Go to the start page",
} as const;
