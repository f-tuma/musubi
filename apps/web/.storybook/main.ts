import type { StorybookConfig } from "@storybook/tanstack-react";

import { devAllowedHosts } from "../dev-allowed-hosts";

const config: StorybookConfig = {
  addons: [
    "@storybook/addon-docs",
    "@storybook/addon-a11y",
    "@storybook/addon-vitest",
    "@chromatic-com/storybook",
  ],
  core: {
    allowedHosts: devAllowedHosts,
  },
  framework: {
    name: "@storybook/tanstack-react",
    options: {},
  },
  stories: ["../src/**/*.stories.@(ts|tsx)"],
};

export default config;
