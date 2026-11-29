import 'dart:convert';
import 'dart:io';

import '../lib/config/env.dart';

void main(List<String> arguments) {
  if (arguments.length != 1) {
    stderr.writeln('Provide the path for the Flutter build defines JSON.');
    exitCode = 2;
    return;
  }
  final variables = Platform.environment;
  try {
    final environment = parseEnvironment(
      variables['INVEXA_BUILD_TARGET'] ?? 'production',
    );
    final defines = {'INVEXA_ENV': environment.name};
    switch (environment) {
      case InvexaEnvironment.production:
        break;
      case InvexaEnvironment.staging:
        defines['INVEXA_API_BASE'] = resolveApiBase(
          fromDefine: variables['INVEXA_STAGING_API_ORIGIN'] ?? '',
          environment: environment,
        );
        defines['INVEXA_WEB_APP_URL'] =
            resolveWorkspaceOrigin(
              fromDefine: variables['INVEXA_STAGING_WEB_ORIGIN'] ?? '',
              environment: environment,
            ).origin;
        final panel = resolveControlPanelOrigin(
          fromDefine: variables['INVEXA_STAGING_CONTROL_ORIGIN'] ?? '',
          environment: environment,
        );
        if (panel != null) defines['INVEXA_CONTROL_PANEL_URL'] = panel.origin;
        break;
      case InvexaEnvironment.development:
        throw StateError('Packaged builds require production or staging.');
    }
    File(arguments.single).writeAsStringSync(jsonEncode(defines));
  } on StateError catch (error) {
    stderr.writeln(error.message);
    exitCode = 1;
  }
}
