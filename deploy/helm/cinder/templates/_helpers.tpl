{{- define "cinder.name" -}}
{{- .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "cinder.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "cinder.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "cinder.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "cinder.selector" -}}
app.kubernetes.io/name: {{ include "cinder.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .group }}
{{- end -}}

{{- define "cinder.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end -}}

{{/* Environment shared by every cinder container. */}}
{{- define "cinder.env" -}}
- name: PORT
  value: {{ .Values.port | quote }}
- name: HOST
  value: "0.0.0.0"
{{- if or .Values.config .Values.configFiles }}
{{- if .Values.config }}
- name: CINDER_CONFIG
  value: /etc/cinder/cinder.config.ts
{{- end }}
{{- end }}
{{- range $k, $v := .Values.env }}
- name: {{ $k }}
  value: {{ $v | quote }}
{{- end }}
{{- end -}}

{{- define "cinder.envFrom" -}}
{{- if .Values.existingSecret }}
- secretRef:
    name: {{ .Values.existingSecret }}
{{- end }}
{{- end -}}

{{- define "cinder.configVolume" -}}
{{- if or .Values.config .Values.configFiles }}
- name: config
  configMap:
    name: {{ .name }}
{{- end }}
{{- end -}}

{{- define "cinder.configMount" -}}
{{- if or .Values.config .Values.configFiles }}
- name: config
  mountPath: /etc/cinder
  readOnly: true
{{- end }}
{{- end -}}

{{- define "cinder.configData" -}}
{{- if .Values.config }}
cinder.config.ts: |
{{ .Values.config | indent 2 }}
{{- end }}
{{- range $k, $v := .Values.configFiles }}
{{ $k }}: |
{{ $v | indent 2 }}
{{- end }}
{{- end -}}

{{/* The roles of a group, with wire added when the wire role runs in it ("all" already includes it). */}}
{{- define "cinder.roles" -}}
{{- $roles := splitList "," (.roles | replace " " "") -}}
{{- if and .wire (not (has "all" $roles)) (not (has "wire" $roles)) -}}
{{- $roles = append $roles "wire" -}}
{{- end -}}
{{- join "," $roles -}}
{{- end -}}
