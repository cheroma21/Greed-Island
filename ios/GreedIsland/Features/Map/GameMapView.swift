import CoreLocation
import MapKit
import SwiftUI

/// The world map with the player's avatar. Uses MapKit until the Mapbox account exists;
/// everything map-specific stays inside this file so swapping renderers is local.
struct GameMapView: View {
    @Environment(AppModel.self) private var model
    @State private var camera: MapCameraPosition = .userLocation(fallback: .region(Self.batonRouge))
    @State private var showingCards = false

    static let batonRouge = MKCoordinateRegion(
        center: CLLocationCoordinate2D(latitude: 30.4515, longitude: -91.1871),
        span: MKCoordinateSpan(latitudeDelta: 0.05, longitudeDelta: 0.05)
    )

    var body: some View {
        let location = model.location
        ZStack(alignment: .top) {
            Map(position: $camera, interactionModes: [.zoom, .rotate, .pitch]) {
                if let coordinate = location.coordinate {
                    Annotation("You", coordinate: coordinate, anchor: .center) {
                        AvatarMarker()
                    }
                    .annotationTitles(.hidden)
                }
            }
            .mapStyle(.standard(elevation: .realistic, emphasis: .muted, pointsOfInterest: .excludingAll, showsTraffic: false))
            .mapControls { MapCompass() }
            .ignoresSafeArea()

            if location.speedLocked {
                SpeedLockBanner()
            } else if location.authorization == .denied || location.authorization == .restricted {
                Banner(text: "Location is off. Turn it on in Settings to play.", systemImage: "location.slash")
            }
        }
        .overlay(alignment: .bottomLeading) {
            Button { showingCards = true } label: {
                Image(systemName: "rectangle.stack.fill")
                    .font(.title)
                    .padding(14)
                    .background(.ultraThinMaterial, in: Circle())
            }
            .accessibilityLabel("Binder and Deck")
            .padding()
        }
        .sheet(isPresented: $showingCards) {
            InventoryView(model: model.inventory)
        }
        .overlay(alignment: .bottomTrailing) {
            Menu {
                Button("Recenter") { camera = .userLocation(fallback: .region(Self.batonRouge)) }
                Button("Sign out", role: .destructive) { Task { await model.signOut() } }
            } label: {
                Image(systemName: "ellipsis.circle.fill").font(.largeTitle)
            }
            .padding()
        }
        .onAppear {
            location.requestPermission()
            location.start()
        }
    }
}

private struct AvatarMarker: View {
    var body: some View {
        ZStack {
            Circle().fill(.orange.opacity(0.25)).frame(width: 44, height: 44)
            Circle().fill(.orange).frame(width: 22, height: 22)
                .overlay(Circle().stroke(.white, lineWidth: 3))
        }
    }
}

private struct SpeedLockBanner: View {
    var body: some View {
        Banner(text: "Moving too fast to play. Game paused until you slow down.", systemImage: "car.fill")
    }
}

private struct Banner: View {
    let text: String
    let systemImage: String

    var body: some View {
        Label(text, systemImage: systemImage)
            .font(.callout.weight(.semibold))
            .padding(12)
            .frame(maxWidth: .infinity)
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12))
            .padding()
    }
}
