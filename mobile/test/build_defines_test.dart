import 'package:flutter_test/flutter_test.dart';

import '../scripts/write_build_defines.dart';

void main() {
  const staging = {
    'INVEXA_BUILD_TARGET': 'staging',
    'INVEXA_STAGING_API_ORIGIN': 'https://api.example.test/',
    'INVEXA_STAGING_WEB_ORIGIN': 'https://workspace.example.test/',
  };

  test('production builds ignore staging configuration', () {
    expect(buildDefines({...staging, 'INVEXA_BUILD_TARGET': 'production'}), {
      'INVEXA_ENV': 'production',
    });
  });

  test('staging builds use normalized HTTPS origins', () {
    final expected = {
      'INVEXA_ENV': 'staging',
      'INVEXA_API_BASE': 'https://api.example.test',
      'INVEXA_WEB_APP_URL': 'https://workspace.example.test',
    };
    expect(buildDefines(staging), expected);
    expect(
      buildDefines({
        ...staging,
        'INVEXA_STAGING_CONTROL_ORIGIN': 'https://control.example.test/',
      }),
      {...expected, 'INVEXA_CONTROL_PANEL_URL': 'https://control.example.test'},
    );
  });

  test('staging builds reject missing origins and production hosts', () {
    for (final name in [
      'INVEXA_STAGING_API_ORIGIN',
      'INVEXA_STAGING_WEB_ORIGIN',
    ]) {
      expect(() => buildDefines({...staging, name: ''}), throwsStateError);
    }
    for (final name in [
      'INVEXA_STAGING_API_ORIGIN',
      'INVEXA_STAGING_WEB_ORIGIN',
      'INVEXA_STAGING_CONTROL_ORIGIN',
    ]) {
      expect(
        () => buildDefines({...staging, name: 'https://invexaretail.com'}),
        throwsStateError,
      );
    }
  });
}
