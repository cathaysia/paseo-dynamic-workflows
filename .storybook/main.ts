import type { StorybookConfig } from "@storybook/react-vite";
import { resolve } from "node:path";

const config: StorybookConfig = {
  stories: ["../stories/**/*.stories.@(js|jsx|mjs|ts|tsx)"],
  framework: {
    name: "@storybook/react-vite",
    options: {},
  },
  async viteFinal(config) {
    config.resolve = config.resolve || {};
    config.resolve.alias = {
      ...(Array.isArray(config.resolve.alias) ? {} : config.resolve.alias),
      "react-native": "react-native-web",
      "@getpaseo/plugin/client/ui": resolve(
        import.meta.dirname,
        "./paseo-ui-mock.tsx"
      ),
    };
    return config;
  },
};

export default config;
