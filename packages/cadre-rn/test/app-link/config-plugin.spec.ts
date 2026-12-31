/**
 * The kit's config plugin (`app.plugin.cjs`, CommonJS) registers the URL schemes of the known Sereus
 * apps and keeps its own copy of the list; it must match `@serfab/cadre-client/app-link`'s.
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { KNOWN_SEREUS_APPS } from '@serfab/cadre-client/app-link';

describe('config plugin', () => {
	it('lists the same known apps as cadre-client, since the CommonJS plugin keeps its own copy', () => {
		const plugin = createRequire(import.meta.url)('../../app.plugin.cjs') as { KNOWN_SEREUS_APPS: unknown };
		expect(plugin.KNOWN_SEREUS_APPS).toEqual(KNOWN_SEREUS_APPS);
	});
});

describe('config plugin: glog headers', () => {
	const plugin = createRequire(import.meta.url)('../../app.plugin.cjs') as { addGlogModulemapHook(podfile: string): string };
	const podfile = [
		'  post_install do |installer|',
		'    react_native_post_install(',
		'      installer,',
		"      config[:reactNativePath],",
		'      :mac_catalyst_enabled => false,',
		'    )',
		'  end',
		'',
	].join('\n');

	it('adds the step after react_native_post_install, inside post_install', () => {
		const out = plugin.addGlogModulemapHook(podfile);
		expect(out.indexOf('textual header "glog/logging.h"')).toBeGreaterThan(out.indexOf('react_native_post_install('));
		expect(out.indexOf('textual header "glog/logging.h"')).toBeLessThan(out.lastIndexOf('  end'));
	});

	it('adds it once, however often prebuild runs', () => {
		const once = plugin.addGlogModulemapHook(podfile);
		expect(plugin.addGlogModulemapHook(once)).toBe(once);
	});

	it('leaves a Podfile without react_native_post_install alone', () => {
		expect(plugin.addGlogModulemapHook('platform :ios\n')).toBe('platform :ios\n');
	});
});
