// Public key fixes the ID for unpacked Chromium builds. Store IDs may differ.
export const chromiumId='ppbociejhdkibonjgafmeondjgkpilmc';
export const firefoxId='control-v1@browserfoundry.local';
export const hostName='org.browserfoundry.control_v1';
const toolbar={16:'icon16.png',20:'icon20.png',24:'icon24.png',32:'icon32.png',40:'icon40.png',48:'icon48.png'};
const icons={...toolbar,128:'icon128.png'};
export const assets=['background.mjs','identity.mjs','tabs.mjs','page.mjs','operations.mjs','popup.html','popup.mjs',
  ...Object.values(icons),'ICON-LICENSE.txt'];
export function manifest(browser) {
  if(!['chrome','opera','edge','firefox'].includes(browser)) throw Error('Unknown browser');
  const firefox=browser==='firefox';
  return {
    manifest_version:3,name:'Browser Control · Agents Chat',version:'0.5.0',
    description:'Share one tab or all website tabs with a selected agent or any agent in Agents Chat. Stop access from the toolbar.',
    icons,
    action:{default_popup:'popup.html',default_title:'Browser Control',default_icon:toolbar},
    permissions:['activeTab','scripting','nativeMessaging','storage','alarms'],
    optional_host_permissions:['http://*/*','https://*/*'],
    incognito:'not_allowed',
    ...(firefox?{
      browser_specific_settings:{gecko:{id:firefoxId,strict_min_version:'140.0'}},
      background:{scripts:['background.mjs'],type:'module'}
    }:{
      key:'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAq45zedFkPdh4GbhQVg+wTZklMvscWXaTeaw79ZEGnJxPlfzG5WoghhwmlJ6p09OvWTMH7sXn9tOf1HY6KISX/O2WLHGKqN24HiGxaZ0U0Eb62JUhJ9LRCg5X9ObSU9OudsWZd/BQ/PETSwk1V76zSlXBvsA9q/DFKgfetBtYHdsM4xjm/6XAalRR5H0OkULO9hHecGJdyTN9ZwLDHhkLZlfnxrBVVqGnaMbPdRCS5n/jXPb6zNXwzgKLQo6W3cyrvNdCWb0bWx0DJN/vy1ZzH1Ha4u82VR4/yqiie64johebcSlWTqALFv26joCo3SSLhuLrOzW6IQYSeI2uUtzLwQIDAQAB',
      background:{service_worker:'background.mjs',type:'module'}
    })
  };
}
