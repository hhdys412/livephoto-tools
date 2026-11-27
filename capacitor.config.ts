import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.livephototools.app',
  appName: 'LivePhoto Studio',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
};

export default config;
