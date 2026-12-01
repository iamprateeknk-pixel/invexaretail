import 'dart:convert';
import 'dart:io';

import 'package:invexaretail_mobile/config/env.dart';

void main(List<String> arguments) {
  if (arguments.length != 1) {
    stderr.writeln('Provide the path for the Flutter build defines JSON.');
    exitCode = 2;
    return;
  }
  try {
    File(
      arguments.single,
    ).writeAsStringSync(jsonEncode(buildDefines(Platform.environment)));
  } on StateError catch (error) {
    stderr.writeln(error.message);
    exitCode = 1;
  }
}

Map<String, String> buildDefines(Map<String, String> variables) {
  final environment = parseEnvironment(
    variables['INVEXA_BUILD_TARGET'] ?? 'production',
  );
  switch (environment) {
    case InvexaEnvironment.production:
      return {'INVEXA_ENV': 'production'};
    case InvexaEnvironment.staging:
      final panel = resolveControlPanelOrigin(
        fromDefine: variables['INVEXA_STAGING_CONTROL_ORIGIN'] ?? '',
        environment: environment,
      );
      return {
        'INVEXA_ENV': 'staging',
        'INVEXA_API_BASE': resolveApiBase(
          fromDefine: variables['INVEXA_STAGING_API_ORIGIN'] ?? '',
          environment: environment,
        ),
        'INVEXA_WEB_APP_URL':
            resolveWorkspaceOrigin(
              fromDefine: variables['INVEXA_STAGING_WEB_ORIGIN'] ?? '',
              environment: environment,
            ).origin,
        if (panel != null) 'INVEXA_CONTROL_PANEL_URL': panel.origin,
      };
    case InvexaEnvironment.development:
      throw StateError('Packaged builds require production or staging.');
  }
}
